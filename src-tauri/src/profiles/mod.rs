//! Profiles: the store, and everything done to profiles that needs no
//! running browser. Launching (group E) builds on `set_running`,
//! `seal_data`/`unseal_data` and the history log here.
//!
//! On disk, one folder per profile under `profiles/`:
//! - profile.json: the profile; a locked profile leaves its secrets out
//! - secrets.enc: those secrets, encrypted with the profile password
//! - fingerprint.json: the full fingerprint record the engine drew
//! - data/: the browser's user data; data.sealed when encrypted at rest
//! - downloads/, history.jsonl, screenshot.jpg (preview taken while it runs)
//!
//! Errors meant for the window start with a code in brackets
//! ("[locked] ..."), which it reads to react (ask for the password, ...).

pub mod archive;
pub mod commands;
pub mod importer;
pub mod launcher;
pub mod library;
pub mod live;
pub mod model;
pub mod extensions;
pub mod proxies;
pub mod robot;
pub mod sitedata;
pub mod secure;
pub mod zipdir;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use chrono::Utc;
use once_cell::sync::{Lazy, OnceCell};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::{engine, paths, settings};
use library::Library;
pub use model::*;
use secure::SecretKey;

pub const CHANGED_EVENT: &str = "profiles://changed";
pub const LIBRARY_EVENT: &str = "library://changed";
pub const JOB_EVENT: &str = "profiles://job";

const SEALED_MAGIC: &[u8; 8] = b"CAMOUSEA";

static APP: OnceCell<AppHandle> = OnceCell::new();
pub(crate) static STORE: Lazy<RwLock<Store>> = Lazy::new(|| RwLock::new(Store::default()));
/// Keys of the locked profiles unlocked in this session.
static KEYS: Lazy<Mutex<HashMap<String, SecretKey>>> = Lazy::new(|| Mutex::new(HashMap::new()));
/// Profiles whose browser is open (group E keeps this current).
static RUNNING: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));
/// Profiles some job is working on (sealing, cloning, exporting).
static BUSY: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));
static CANCELLED: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

#[derive(Default)]
pub struct Store {
  pub profiles: BTreeMap<String, Profile>,
  pub library: Library,
}

/* ------------------------------------------------------------ errors */

pub fn coded(code: &str, message: impl std::fmt::Display) -> anyhow::Error {
  anyhow!("[{code}] {message}")
}

/* ------------------------------------------------------------ paths */

pub fn profile_dir(id: &str) -> PathBuf {
  paths::get().profiles_dir.join(id)
}

pub fn data_dir(id: &str) -> PathBuf {
  profile_dir(id).join("data")
}

pub fn downloads_dir(id: &str) -> PathBuf {
  profile_dir(id).join("downloads")
}

fn library_file() -> PathBuf {
  paths::get().root.join("library.json")
}

fn check_id(id: &str) -> Result<()> {
  if valid_id(id) {
    Ok(())
  } else {
    Err(coded("bad_request", format!("bad profile id {id:?}")))
  }
}

/* ------------------------------------------------------------ startup */

pub fn init(app: &AppHandle) {
  let _ = APP.set(app.clone());
  if let Err(e) = load() {
    tracing::error!("could not load profiles: {e:#}");
  }
  proxies::load();
  extensions::load();
  std::thread::spawn(|| loop {
    let days = settings::get().trash_retention_days;
    match purge_trash(days) {
      Ok(0) => {}
      Ok(n) => tracing::info!(count = n, "emptied old profiles from the trash"),
      Err(e) => tracing::warn!("trash cleanup failed: {e:#}"),
    }
    std::thread::sleep(Duration::from_secs(6 * 3600));
  });
}

fn load() -> Result<()> {
  let mut reseal_library = false;
  let mut library: Library = match std::fs::read(library_file()) {
    Ok(bytes) => match crate::vault::from_slice_sealed::<Library>(&bytes, LIBRARY_SECRETS) {
      Ok((lib, found)) => {
        reseal_library = found.plain > 0;
        lib
      }
      Err(e) => {
        let backup = library_file().with_extension(format!("broken-{}.json", Utc::now().format("%Y%m%d-%H%M%S")));
        let _ = std::fs::copy(library_file(), &backup);
        tracing::warn!("library.json unreadable ({e}); kept a copy at {}", backup.display());
        Library::default()
      }
    },
    Err(_) => Library::default(),
  };
  let mut reseal = Vec::new();
  let seeded = library.seeded;
  library.seed(&settings::get().language);
  library.sanitize();

  let mut profiles = BTreeMap::new();
  let dir = &paths::get().profiles_dir;
  for entry in std::fs::read_dir(dir).with_context(|| format!("reading {}", dir.display()))? {
    let entry = entry?;
    let name = entry.file_name().to_string_lossy().into_owned();
    let path = entry.path();
    // Left over from a create, clone or import that did not finish.
    if name.starts_with(".creating-") || name.starts_with(".importing-") || name.starts_with(".deleting-") {
      let _ = std::fs::remove_dir_all(&path);
      continue;
    }
    if !valid_id(&name) || !path.join("profile.json").is_file() {
      continue;
    }
    match read_profile(&path) {
      Ok((mut p, plain)) => {
        if plain {
          reseal.push(name.clone());
        }
        p.id = name.clone();
        sanitize_profile(&mut p);
        if p.group_id.as_deref().is_some_and(|g| !library.has_group(g)) {
          p.group_id = None;
        }
        if p.status_id.as_deref().is_some_and(|s| !library.has_status(s)) {
          p.status_id = None;
        }
        library.learn_tags(&p.tags);
        profiles.insert(name, p);
      }
      Err(e) => tracing::warn!(profile = %name, "skipped a profile that could not be read: {e:#}"),
    }
  }
  tracing::info!(count = profiles.len(), "profiles loaded");
  let mut store = STORE.write();
  store.profiles = profiles;
  store.library = library;
  if !seeded || (reseal_library && crate::vault::ready()) {
    save_library(&store.library)?;
  }
  if crate::vault::ready() && !reseal.is_empty() {
    // Secrets from before the vault: sealed now.
    for id in &reseal {
      if let Some(p) = store.profiles.get(id) {
        if let Err(e) = write_profile(p) {
          tracing::warn!(profile = %id, "could not seal the profile's secrets: {e:#}");
        }
      }
    }
    tracing::info!(count = reseal.len(), "sealed profile secrets in the vault");
  }
  Ok(())
}

/// What a profile file keeps sealed with the vault (see vault.rs); a locked
/// profile keeps them in secrets.enc instead.
const PROFILE_SECRETS: &[&str] = &["proxy.username", "proxy.password", "proxy.config", "notes", "totp.*.secret"];
/// Templates carry a proxy too.
const LIBRARY_SECRETS: &[&str] = &["templates.*.settings.proxy.username", "templates.*.settings.proxy.password", "templates.*.settings.proxy.config"];

/// A profile from its folder, and whether it held secrets in plain.
fn read_profile(dir: &Path) -> Result<(Profile, bool)> {
  let bytes = std::fs::read(dir.join("profile.json"))?;
  let (mut p, found): (Profile, _) = crate::vault::from_slice_sealed(&bytes, PROFILE_SECRETS)?;
  if p.lock.is_some() {
    // Whatever a hand edit left in the file, a locked profile shows nothing.
    p.take_secrets();
  }
  Ok((p, found.plain > 0))
}

/* ------------------------------------------------------------ saving */

fn save_library(lib: &Library) -> Result<()> {
  paths::write_atomic(&library_file(), &crate::vault::to_vec_sealed(lib, LIBRARY_SECRETS)?)?;
  Ok(())
}

/// Write a profile: secrets go to secrets.enc when it is locked (and only
/// while unlocked: a sealed profile's secrets are not in memory to write).
pub(crate) fn write_profile(p: &Profile) -> Result<()> {
  let dir = profile_dir(&p.id);
  std::fs::create_dir_all(&dir)?;
  let mut disk = p.clone();
  if p.lock.is_some() {
    let secrets = disk.take_secrets();
    if let Some(key) = KEYS.lock().get(&p.id) {
      let bytes = zeroize::Zeroizing::new(serde_json::to_vec(&secrets)?);
      paths::write_atomic(&dir.join("secrets.enc"), &secure::seal(key, &bytes))?;
    }
  }
  paths::write_atomic(&dir.join("profile.json"), &crate::vault::to_vec_sealed(&disk, PROFILE_SECRETS)?)?;
  Ok(())
}

fn read_secrets(id: &str, key: &SecretKey) -> Result<Secrets> {
  match std::fs::read(profile_dir(id).join("secrets.enc")) {
    Ok(bytes) => Ok(serde_json::from_slice(&secure::open(key, &bytes)?)?),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Secrets::default()),
    Err(e) => Err(e.into()),
  }
}

/* ------------------------------------------------------------ events */

pub(crate) fn app() -> Option<&'static AppHandle> {
  APP.get()
}

pub fn is_sealed(p: &Profile) -> bool {
  p.lock.is_some() && !KEYS.lock().contains_key(&p.id)
}

pub fn is_running(id: &str) -> bool {
  RUNNING.lock().contains(id)
}

/// What the window sees: no lock salt, no TOTP secrets, plus state flags.
pub fn view(p: &Profile) -> Value {
  let mut v = serde_json::to_value(p).unwrap_or(Value::Null);
  let dir = profile_dir(&p.id);
  if let Value::Object(o) = &mut v {
    o.insert(
      "lock".into(),
      match &p.lock {
        Some(l) => json!({ "hint": l.hint, "encryptData": l.encrypt_data }),
        None => Value::Null,
      },
    );
    o.insert(
      "totp".into(),
      Value::Array(
        p.totp
          .iter()
          .map(|t| json!({ "id": t.id, "label": t.label, "issuer": t.issuer, "algorithm": t.algorithm, "digits": t.digits, "period": t.period }))
          .collect(),
      ),
    );
    o.insert("locked".into(), json!(p.lock.is_some()));
    o.insert("sealed".into(), json!(is_sealed(p)));
    o.insert("running".into(), json!(is_running(&p.id)));
    o.insert("run".into(), json!(launcher::run_info(&p.id)));
    o.insert("busy".into(), json!(BUSY.lock().contains(&p.id)));
    o.insert("dataSealed".into(), json!(dir.join("data.sealed").is_file()));
    let shot = dir.join("screenshot.jpg");
    o.insert(
      "screenshotAt".into(),
      shot
        .metadata()
        .and_then(|m| m.modified())
        .ok()
        .map(|t| json!(chrono::DateTime::<Utc>::from(t)))
        .unwrap_or(Value::Null),
    );
  }
  v
}

pub(crate) fn emit_changed(upserted: &[String], removed: &[String]) {
  let Some(app) = app() else { return };
  let store = STORE.read();
  let views: Vec<Value> = upserted.iter().filter_map(|id| store.profiles.get(id)).map(view).collect();
  let _ = app.emit(CHANGED_EVENT, json!({ "upserted": views, "removed": removed }));
  drop(store);
  crate::sync::changed();
}

fn emit_library() {
  if let Some(app) = app() {
    let _ = app.emit(LIBRARY_EVENT, &STORE.read().library);
  }
  crate::sync::changed();
}

fn emit_job(payload: Value) {
  if let Some(app) = app() {
    let _ = app.emit(JOB_EVENT, payload);
  }
}

/* ------------------------------------------------------------ history */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
  pub at: chrono::DateTime<Utc>,
  pub kind: String,
  #[serde(default, skip_serializing_if = "Value::is_null")]
  pub detail: Value,
}

const HISTORY_MAX_BYTES: u64 = 1 << 20;

pub fn log_history(id: &str, kind: &str, detail: Value) {
  // Browser data changed while closed: sync looks at it on the next pass.
  if matches!(kind, "cookies_changed" | "site_data_changed" | "data_cleared" | "imported" | "imported_from" | "robot" | "recipe" | "cloned") {
    crate::sync::mark_dirty(id);
    crate::sync::changed();
  }
  let file = profile_dir(id).join("history.jsonl");
  let entry = HistoryEntry { at: Utc::now(), kind: kind.into(), detail };
  let write = || -> std::io::Result<()> {
    // Keep the newest half when the log grows past its cap.
    if file.metadata().map(|m| m.len()).unwrap_or(0) > HISTORY_MAX_BYTES {
      let text = std::fs::read_to_string(&file).unwrap_or_default();
      let lines: Vec<&str> = text.lines().collect();
      let keep = lines[lines.len() / 2..].join("\n") + "\n";
      paths::write_atomic(&file, keep.as_bytes())?;
    }
    let mut f = paths::open_private(&file, true)?;
    writeln!(f, "{}", serde_json::to_string(&entry).unwrap_or_default())
  };
  if let Err(e) = write() {
    tracing::debug!(profile = id, "history not written: {e}");
  }
}

pub fn history(id: &str, limit: usize) -> Result<Vec<HistoryEntry>> {
  check_id(id)?;
  let file = profile_dir(id).join("history.jsonl");
  let Ok(f) = std::fs::File::open(&file) else { return Ok(Vec::new()) };
  let mut out: Vec<HistoryEntry> =
    std::io::BufReader::new(f).lines().map_while(Result::ok).filter_map(|l| serde_json::from_str(&l).ok()).collect();
  if out.iter().any(|h| h.kind == "totp_added" && !h.detail.is_null()) {
    forget_totp_labels(id);
    for h in out.iter_mut().filter(|h| h.kind == "totp_added") {
      h.detail = Value::Null;
    }
  }
  out.reverse();
  out.truncate(limit.max(1));
  Ok(out)
}

/// Older versions wrote the 2FA account's name into the History, which a
/// locked profile shows (and keeps on disk) without its password: taken out
/// of the file. Runs when the History is read and when a password is set.
fn forget_totp_labels(id: &str) {
  let file = profile_dir(id).join("history.jsonl");
  let Ok(text) = std::fs::read_to_string(&file) else { return };
  if let Some(clean) = without_totp_labels(&text) {
    if let Err(e) = paths::write_atomic(&file, clean.as_bytes()) {
      tracing::debug!(profile = id, "history not rewritten: {e}");
    }
  }
}

/// The history.jsonl text without the details of its totp_added entries;
/// None when it has none to take out.
fn without_totp_labels(text: &str) -> Option<String> {
  let mut changed = false;
  let lines: Vec<String> = text
    .lines()
    .map(|l| match serde_json::from_str::<HistoryEntry>(l) {
      Ok(mut h) if h.kind == "totp_added" && !h.detail.is_null() => {
        changed = true;
        h.detail = Value::Null;
        serde_json::to_string(&h).unwrap_or_default()
      }
      _ => l.to_string(),
    })
    .collect();
  changed.then(|| lines.join("\n") + "\n")
}

/* ------------------------------------------------------------ reads */

pub fn list() -> Vec<Value> {
  STORE.read().profiles.values().map(view).collect()
}

pub fn get(id: &str) -> Result<Profile> {
  STORE.read().profiles.get(id).cloned().ok_or_else(|| coded("not_found", format!("no profile {id}")))
}

pub fn library() -> Library {
  STORE.read().library.clone()
}

/// Every profile that names this build (the Browsers page warns before removing it).
pub fn using_build(engine: &str, build: &str) -> Vec<String> {
  STORE
    .read()
    .profiles
    .values()
    .filter(|p| p.deleted_at.is_none() && p.engine == engine && p.browser_version.as_deref() == Some(build))
    .map(|p| p.name.clone())
    .collect()
}

/* ------------------------------------------------------------ guards */

fn require_unlocked(p: &Profile) -> Result<()> {
  if is_sealed(p) {
    return Err(coded("locked", format!("“{}” is locked", p.name)));
  }
  Ok(())
}

fn require_idle(p: &Profile) -> Result<()> {
  if is_running(&p.id) {
    return Err(coded("running", format!("“{}” is open; close it first", p.name)));
  }
  if BUSY.lock().contains(&p.id) {
    return Err(coded("busy", format!("“{}” is busy with another task", p.name)));
  }
  Ok(())
}

/// Hold a profile for a long task; released on drop.
struct BusyGuard(Vec<String>);

impl BusyGuard {
  fn take(ids: &[String]) -> Result<Self> {
    let mut busy = BUSY.lock();
    if let Some(id) = ids.iter().find(|id| busy.contains(*id)) {
      return Err(coded("busy", format!("profile {id} is busy with another task")));
    }
    busy.extend(ids.iter().cloned());
    Ok(Self(ids.to_vec()))
  }
}

impl Drop for BusyGuard {
  fn drop(&mut self) {
    {
      let mut busy = BUSY.lock();
      for id in &self.0 {
        busy.remove(id);
      }
    }
    // Views sent while the task ran still say "busy"; send them again.
    emit_changed(&self.0, &[]);
  }
}

/* ------------------------------------------------------------ helpers */

pub(crate) fn new_id() -> String {
  uuid::Uuid::new_v4().to_string()
}

fn next_order(store: &Store) -> f64 {
  store.profiles.values().map(|p| p.order).fold(-1.0, f64::max) + 1.0
}

/// Names for N profiles. `{n}` is the number, `{0n}` the number padded to
/// the width of the last one, `{name}` the base name, `{date}` today.
pub fn make_name(pattern: &str, base: &str, number: u32, last: u32, count: u32) -> String {
  let base = if base.trim().is_empty() { "Profile" } else { base.trim() };
  let pattern = pattern.trim();
  let pattern = if pattern.is_empty() {
    if count <= 1 {
      return base.to_string();
    }
    "{name} {n}"
  } else {
    pattern
  };
  let width = last.to_string().len();
  let out = pattern
    .replace("{0n}", &format!("{number:0width$}"))
    .replace("{n}", &number.to_string())
    .replace("{name}", base)
    .replace("{date}", &chrono::Local::now().format("%Y-%m-%d").to_string());
  if count > 1 && out == pattern && !pattern.contains("{n}") && !pattern.contains("{0n}") {
    format!("{out} {number}")
  } else {
    out
  }
}

/// A profile follows its group into (or out of) a team (J2). Without a
/// group it stays where it is.
pub(crate) fn follow_group(p: &mut Profile, lib: &Library) {
  if let Some(g) = p.group_id.as_deref().and_then(|g| lib.groups.iter().find(|x| x.id == g)) {
    p.team = g.team.clone();
  }
}

/// Changing a profile's group does not move it to another space (that is
/// the sync move, which checks the team role): a group of another space
/// is not taken, the profile keeps the one it had.
pub(crate) fn keep_space(p: &mut Profile, before: Option<String>, lib: &Library) {
  let team_of = |g: &str| lib.groups.iter().find(|x| x.id == g).map(|x| x.team.clone());
  if let Some(g) = p.group_id.clone() {
    if team_of(&g) != Some(p.team.clone()) {
      p.group_id = before.filter(|b| team_of(b) == Some(p.team.clone()));
    }
  }
}

fn validate_refs(s: &mut ProfileSettings, lib: &Library) {
  if s.group_id.as_deref().is_some_and(|g| !lib.has_group(g)) {
    s.group_id = None;
  }
  if s.status_id.as_deref().is_some_and(|x| !lib.has_status(x)) {
    s.status_id = None;
  }
}

/// Deep merge; null removes.
fn merge(target: &mut Value, patch: Value) {
  match (target, patch) {
    (Value::Object(t), Value::Object(p)) => {
      for (k, v) in p {
        if v.is_null() {
          t.remove(&k);
        } else {
          merge(t.entry(k).or_insert(Value::Null), v);
        }
      }
    }
    (t, p) => *t = p,
  }
}

/// Fingerprint options the form sends whole (the overrides, the profile's own
/// prefs, the ICC profile): a key left out of the new set is gone. Merged key
/// by key, a value cleared in the form stayed saved and kept applying at every
/// launch.
const WHOLE_OPTIONS: [&str; 3] = ["overrides", "extraPrefs", "displayProfile"];

/// `merge` for a profile patch, with WHOLE_OPTIONS replaced rather than merged.
fn merge_profile(target: &mut Value, patch: Value) {
  for key in WHOLE_OPTIONS {
    let sent = patch.get("fingerprintOptions").and_then(|fo| fo.get(key));
    if sent.is_some_and(Value::is_object) {
      if let Some(fo) = target.get_mut("fingerprintOptions").and_then(Value::as_object_mut) {
        // An empty object, not none: the new set's nulls still remove nothing
        // and are not stored.
        fo.insert(key.into(), json!({}));
      }
    }
  }
  merge(target, patch);
}

/// The settings that shape what a launch presents, for the engine to read it
/// without a browser (fingerprint.generate, fingerprint.inspect): the build
/// the profile opens with (its version, its fit to this display), the
/// languages set by hand (the whole list), canvas, WebGL and the overrides.
/// With no build installed the engine summarizes the record alone, and the
/// first launch fills in the rest.
async fn identity_params(engine_id: &str, s: &ProfileSettings) -> serde_json::Map<String, Value> {
  let executable = launcher::pick_build_for(engine_id, s.browser_version.as_deref())
    .await
    .map(|b| b["executable"].clone())
    .unwrap_or(Value::Null);
  let locale = if s.locale.mode == "manual" && !s.locale.value.trim().is_empty() { json!(s.locale.value.trim()) } else { Value::Null };
  let fo = &s.fingerprint_options;
  let mut map = serde_json::Map::new();
  map.insert("executable".into(), executable);
  map.insert("locale".into(), locale);
  map.insert("canvasNoise".into(), fo.get("canvasNoise").cloned().unwrap_or(Value::Null));
  map.insert("blockWebgl".into(), json!(fo.get("blockWebgl").and_then(Value::as_bool).unwrap_or(false)));
  map.insert("overrides".into(), fo.get("overrides").filter(|v| v.is_object()).cloned().unwrap_or(Value::Null));
  map
}

/// Read again what a profile's launch presents (fingerprint.inspect) and
/// store it as its summary: after a browser update (the version follows the
/// build) or a change of the settings that shape it. A profile drawn before
/// identities were kept gets one here. Errors leave the summary as it was.
pub(crate) async fn refresh_fingerprint(id: &str) -> Result<()> {
  let p = get(id)?;
  if !profile_dir(id).join("fingerprint.json").is_file() {
    return Ok(());
  }
  let mut params = identity_params(&p.engine, &p.settings()).await;
  if params.get("executable").is_none_or(Value::is_null) {
    return Ok(());
  }
  params.insert("engine".into(), json!(p.engine));
  params.insert("os".into(), if p.os == "auto" { Value::Null } else { json!(p.os) });
  params.insert("dir".into(), json!(profile_dir(id)));
  let timeout = engine::allowed("fingerprint.inspect").unwrap_or(Duration::from_secs(30));
  let summary = engine::get().call("fingerprint.inspect", Value::Object(params), timeout).await.map_err(|e| coded("fingerprint", e))?;
  if !summary.is_object() {
    return Ok(());
  }
  {
    let mut store = STORE.write();
    let Some(p) = store.profiles.get_mut(id) else { return Ok(()) };
    p.fingerprint = Some(launcher::presented_summary(p.fingerprint.as_ref(), &summary));
    write_profile(p)?;
  }
  emit_changed(&[id.to_string()], &[]);
  Ok(())
}

/// Draw a fingerprint with the engine into `dir`; the summary.
async fn draw_fingerprint(engine_id: &str, os: &str, s: &ProfileSettings, dir: &Path) -> Result<Value> {
  let os = if os == "auto" || os.is_empty() { Value::Null } else { json!(os) };
  let fo = &s.fingerprint_options;
  // Device presets are Camoucat's; Camouwolf always draws.
  let preset = engine_id == "camoucat" && fo.get("source").and_then(Value::as_str) == Some("preset");
  let mut params = json!({
    "engine": engine_id,
    "os": os,
    "screen": fo.get("screen").cloned().unwrap_or(Value::Null),
    "cpu": fo.get("cpu").cloned().unwrap_or(Value::Null),
    "cores": if engine_id == "camouwolf" { fo.get("cores").cloned().unwrap_or(Value::Null) } else { Value::Null },
    // A GPU picked for the one OS asked for; a preset is a real machine with its own.
    "gpu": if preset || os.is_null() { Value::Null } else { fo.get("gpu").cloned().unwrap_or(Value::Null) },
    "source": if preset { "preset" } else { "random" },
    "preset": if preset { fo.get("preset").cloned().unwrap_or(Value::Null) } else { Value::Null },
    // Parts a regenerate keeps (only applies when `dir` already holds a record).
    "keep": fo.get("keep").cloned().unwrap_or(json!([])),
    "dir": dir,
  });
  // The record is resolved for the build the profile opens with, and the
  // summary is what that launch presents.
  if let Value::Object(m) = &mut params {
    m.extend(identity_params(engine_id, s).await);
  }
  let timeout = engine::allowed("fingerprint.generate").unwrap_or(Duration::from_secs(180));
  engine::get().call("fingerprint.generate", params, timeout).await.map_err(|e| coded("fingerprint", e))
}

/* ------------------------------------------------------------ create */

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateInput {
  pub settings: ProfileSettings,
  pub count: u32,
  pub name_pattern: String,
  pub start_number: u32,
  pub password: Option<String>,
  pub password_hint: String,
  pub encrypt_data: bool,
  pub job_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobResult {
  pub job_id: String,
  pub ids: Vec<String>,
  pub failed: usize,
  pub cancelled: bool,
  pub error: Option<String>,
}

pub fn cancel_job(job_id: &str) {
  CANCELLED.lock().insert(job_id.to_string());
}

fn take_cancelled(job_id: &str) -> bool {
  CANCELLED.lock().remove(job_id)
}

pub async fn create(input: CreateInput) -> Result<JobResult> {
  let mut s = input.settings.clone();
  sanitize(&mut s);
  let count = input.count.clamp(1, 500);
  let start = if input.start_number == 0 { 1 } else { input.start_number };
  let job_id = input.job_id.clone().unwrap_or_else(new_id);
  {
    let mut store = STORE.write();
    validate_refs(&mut s, &store.library);
    if store.library.learn_tags(&s.tags) {
      save_library(&store.library)?;
      drop(store);
      emit_library();
    }
  }
  let base_name = if s.name.is_empty() {
    let n = STORE.read().profiles.len() + 1;
    format!("Profile {n}")
  } else {
    s.name.clone()
  };
  let lock = match input.password.as_deref().map(str::trim) {
    Some(pw) if !pw.is_empty() => {
      let pw = pw.to_string();
      let (salt, check, key) = tokio::task::spawn_blocking(move || secure::new_lock(&pw)).await??;
      Some((LockInfo { salt, check, hint: input.password_hint.trim().chars().take(200).collect(), encrypt_data: input.encrypt_data }, key))
    }
    _ => None,
  };

  let mut ids = Vec::new();
  let mut failed = 0usize;
  let mut error = None;
  let mut cancelled = false;
  emit_job(json!({ "jobId": job_id, "kind": "create", "done": 0, "total": count, "failed": 0 }));
  for i in 0..count {
    if take_cancelled(&job_id) {
      cancelled = true;
      break;
    }
    let id = new_id();
    let staging = paths::get().profiles_dir.join(format!(".creating-{id}"));
    std::fs::create_dir_all(&staging)?;
    let summary = match draw_fingerprint(&s.engine, &s.os, &s, &staging).await {
      Ok(v) => v,
      Err(e) => {
        let _ = std::fs::remove_dir_all(&staging);
        failed += 1;
        error = Some(e.to_string());
        // The same cause (no engine, an OS this engine cannot claim) would
        // fail every other one too.
        tracing::warn!("profile create stopped: {e:#}");
        break;
      }
    };
    let mut p = Profile { id: id.clone(), ..Default::default() };
    p.apply_settings(&s);
    follow_group(&mut p, &STORE.read().library);
    p.name = make_name(&input.name_pattern, &base_name, start + i, start + count - 1, count);
    p.os = summary.get("os").and_then(Value::as_str).unwrap_or("windows").to_string();
    p.fingerprint = Some(summary);
    if let Some((info, key)) = &lock {
      p.lock = Some(info.clone());
      KEYS.lock().insert(id.clone(), key.clone());
    }
    std::fs::rename(&staging, profile_dir(&id))?;
    {
      let mut store = STORE.write();
      p.order = next_order(&store);
      write_profile(&p)?;
      store.profiles.insert(id.clone(), p);
    }
    log_history(&id, "created", json!({ "engine": s.engine }));
    ids.push(id.clone());
    emit_changed(&[id], &[]);
    emit_job(json!({ "jobId": job_id, "kind": "create", "done": i + 1, "total": count, "failed": failed }));
  }
  take_cancelled(&job_id);
  emit_job(json!({ "jobId": job_id, "kind": "create", "done": ids.len(), "total": count, "failed": failed, "finished": true, "cancelled": cancelled, "error": error }));
  if ids.is_empty() {
    if let Some(e) = &error {
      bail!("{e}");
    }
  }
  Ok(JobResult { job_id, ids, failed, cancelled, error })
}

/* ------------------------------------------------------------ edit */

/// Keys a locked profile still lets you change: where it is filed.
const ORGANIZE_KEYS: &[&str] = &["groupId", "tags", "statusId", "pinned", "order", "extensions"];

pub async fn update(id: &str, patch: Value) -> Result<Value> {
  check_id(id)?;
  let Value::Object(mut patch) = patch else { bail!("[bad_request] the patch must be an object") };
  for k in PROTECTED_KEYS {
    patch.remove(*k);
  }
  for k in ["locked", "sealed", "running", "busy", "dataSealed", "screenshotAt"] {
    patch.remove(k);
  }
  let before = get(id)?;
  if !patch.keys().all(|k| ORGANIZE_KEYS.contains(&k.as_str())) {
    require_unlocked(&before)?;
  }
  let os_change = patch.get("os").and_then(Value::as_str).map(str::to_string).filter(|o| o != &before.os && o != "auto");
  if let Some(os) = &os_change {
    if !OSES.contains(&os.as_str()) {
      bail!("[bad_request] unknown OS {os}");
    }
    require_idle(&before)?;
  }
  patch.remove("os");
  // The form sends every field; the history lists the ones that changed.
  let before_json = serde_json::to_value(&before)?;
  let changed: Vec<String> = patch.iter().filter(|(k, v)| before_json.get(k.as_str()) != Some(*v)).map(|(k, _)| k.clone()).collect();
  // A new fingerprint source (random draw or a device preset) needs a new record.
  let source_change = patch.get("fingerprintOptions").is_some_and(|fo| {
    let old = &before.fingerprint_options;
    ["source", "preset"].iter().any(|k| fo.get(*k).is_some_and(|v| Some(v) != old.get(*k)))
  });
  if source_change && os_change.is_none() {
    require_idle(&before)?;
  }

  let mut merged = serde_json::to_value(&before)?;
  merge_profile(&mut merged, Value::Object(patch));
  let mut after: Profile = serde_json::from_value(merged).map_err(|e| coded("bad_request", e))?;
  after.id = before.id.clone();
  sanitize_profile(&mut after);
  {
    let mut store = STORE.write();
    let mut s = after.settings();
    validate_refs(&mut s, &store.library);
    after.group_id = s.group_id;
    after.status_id = s.status_id;
    keep_space(&mut after, before.group_id.clone(), &store.library);
    after.updated_at = Utc::now();
    if store.library.learn_tags(&after.tags) {
      save_library(&store.library)?;
    }
    write_profile(&after)?;
    store.profiles.insert(id.to_string(), after);
  }
  emit_library();
  if !changed.is_empty() {
    log_history(id, "edited", json!({ "fields": changed }));
  }
  if let Some(os) = os_change {
    regenerate(id, Some(os)).await?;
  } else if source_change {
    regenerate(id, None).await?;
  } else if changed.iter().any(|k| ["fingerprintOptions", "locale", "browserVersion"].contains(&k.as_str())) {
    // Languages, canvas, WebGL, overrides or the build change what a launch
    // presents: the summary follows them.
    if let Err(e) = refresh_fingerprint(id).await {
      tracing::warn!(id, "could not read the fingerprint again: {e:#}");
    }
  }
  emit_changed(&[id.to_string()], &[]);
  Ok(view(&get(id)?))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BulkPatch {
  /// Fields to set on every profile (proxy, groupId, statusId, locale, ...).
  pub set: serde_json::Map<String, Value>,
  pub tags_add: Vec<String>,
  pub tags_remove: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkResult {
  pub updated: Vec<String>,
  /// Locked, open or busy: left as they were.
  pub skipped: Vec<String>,
}

pub fn bulk_update(ids: &[String], patch: BulkPatch) -> Result<BulkResult> {
  let mut set = patch.set;
  for k in PROTECTED_KEYS.iter().chain(&["os", "name"]) {
    set.remove(*k);
  }
  let organize_only = set.keys().all(|k| ORGANIZE_KEYS.contains(&k.as_str()));
  let mut result = BulkResult::default();
  {
    let mut store = STORE.write();
    let mut tags_add = Vec::new();
    for t in &patch.tags_add {
      let t: String = t.trim().chars().take(50).collect();
      if !t.is_empty() {
        tags_add.push(t);
      }
    }
    if store.library.learn_tags(&tags_add) {
      save_library(&store.library)?;
    }
    let lib = store.library.clone();
    for id in ids {
      let Some(before) = store.profiles.get(id).cloned() else { continue };
      if (!organize_only && is_sealed(&before)) || (set.contains_key("engine") && is_running(id)) {
        result.skipped.push(id.clone());
        continue;
      }
      let mut merged = serde_json::to_value(&before)?;
      merge_profile(&mut merged, Value::Object(set.clone()));
      let mut after: Profile = serde_json::from_value(merged).map_err(|e| coded("bad_request", e))?;
      for t in &tags_add {
        if !after.tags.iter().any(|x| x.eq_ignore_ascii_case(t)) {
          after.tags.push(t.clone());
        }
      }
      after.tags.retain(|t| !patch.tags_remove.iter().any(|r| r.eq_ignore_ascii_case(t)));
      sanitize_profile(&mut after);
      let mut s = after.settings();
      validate_refs(&mut s, &lib);
      after.group_id = s.group_id;
      after.status_id = s.status_id;
      keep_space(&mut after, before.group_id.clone(), &lib);
      after.updated_at = Utc::now();
      write_profile(&after)?;
      store.profiles.insert(id.clone(), after);
      result.updated.push(id.clone());
    }
  }
  for id in &result.updated {
    log_history(id, "edited", json!({ "fields": set.keys().collect::<Vec<_>>(), "bulk": true }));
  }
  emit_library();
  emit_changed(&result.updated, &[]);
  Ok(result)
}

/// Manual order: the ids in the order they should show.
pub fn reorder(ids: &[String]) -> Result<()> {
  let mut store = STORE.write();
  let mut slots: Vec<f64> = ids.iter().filter_map(|id| store.profiles.get(id)).map(|p| p.order).collect();
  slots.sort_by(f64::total_cmp);
  // Reuse the positions the moved profiles held, so profiles not in this
  // view keep their place relative to them.
  slots.dedup();
  while slots.len() < ids.len() {
    let last = slots.last().copied().unwrap_or(0.0);
    slots.push(last + 1.0);
  }
  for (id, order) in ids.iter().zip(slots) {
    if let Some(p) = store.profiles.get_mut(id) {
      if p.order != order {
        p.order = order;
        write_profile(p)?;
      }
    }
  }
  drop(store);
  emit_changed(ids, &[]);
  Ok(())
}

/* ------------------------------------------------------------ fingerprint and engine */

/// A new fingerprint (optionally for another OS); the old one is replaced.
pub async fn regenerate(id: &str, os: Option<String>) -> Result<Value> {
  check_id(id)?;
  let p = get(id)?;
  require_unlocked(&p)?;
  require_idle(&p)?;
  let _busy = BusyGuard::take(&[id.to_string()])?;
  let os = os.unwrap_or_else(|| p.os.clone());
  let summary = draw_fingerprint(&p.engine, &os, &p.settings(), &profile_dir(id)).await?;
  {
    let mut store = STORE.write();
    let Some(p) = store.profiles.get_mut(id) else { bail!("[not_found] profile is gone") };
    p.os = summary.get("os").and_then(Value::as_str).unwrap_or(&os).to_string();
    p.fingerprint = Some(summary);
    p.updated_at = Utc::now();
    write_profile(p)?;
  }
  log_history(id, "fingerprint", json!({ "os": os }));
  emit_changed(&[id.to_string()], &[]);
  Ok(view(&get(id)?))
}

/// Move a profile to the other engine: a fingerprint for it, and the old
/// browser data set aside (data.<engine>) until it is carried over.
pub async fn switch_engine(id: &str, engine_id: &str, version: Option<String>) -> Result<Value> {
  check_id(id)?;
  if !ENGINES.contains(&engine_id) {
    bail!("[bad_request] unknown engine {engine_id}");
  }
  let p = get(id)?;
  require_unlocked(&p)?;
  require_idle(&p)?;
  if p.engine == engine_id {
    return update(id, json!({ "browserVersion": version })).await;
  }
  let _busy = BusyGuard::take(&[id.to_string()])?;
  let staging = paths::get().profiles_dir.join(format!(".creating-{}", new_id()));
  std::fs::create_dir_all(&staging)?;
  let drawn = draw_fingerprint(engine_id, &p.os, &p.settings(), &staging).await;
  let summary = match drawn {
    Ok(v) => v,
    Err(e) => {
      let _ = std::fs::remove_dir_all(&staging);
      // Camouwolf cannot claim every OS: retry with any it can.
      if e.to_string().contains("cannot claim") {
        std::fs::create_dir_all(&staging)?;
        match draw_fingerprint(engine_id, "auto", &p.settings(), &staging).await {
          Ok(v) => v,
          Err(e) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(e);
          }
        }
      } else {
        return Err(e);
      }
    }
  };
  let dir = profile_dir(id);
  let key = key_of(id);
  // The old engine's data, opened if it is sealed, to read what carries over.
  if dir.join("data.sealed").is_file() {
    let (i, k) = (id.to_string(), key.clone().ok_or_else(|| anyhow!("[locked] unlock the profile first"))?);
    tokio::task::spawn_blocking(move || unseal_data(&i, &k)).await??;
  }
  let old_data = data_dir(id);
  let carried = if old_data.exists() {
    let params = json!({ "engine": p.engine, "dir": old_data });
    match engine::get().call("transfer.readProfile", params, Duration::from_secs(120)).await {
      Ok(v) => Some(v),
      Err(e) => {
        tracing::warn!(profile = id, "could not read the old engine's cookies and bookmarks: {e}");
        None
      }
    }
  } else {
    None
  };
  std::fs::rename(staging.join("fingerprint.json"), dir.join("fingerprint.json"))?;
  let _ = std::fs::remove_dir_all(&staging);
  // Set aside as it was: sealed again when the profile encrypts its data.
  let encrypts = p.lock.as_ref().is_some_and(|l| l.encrypt_data);
  for old in [format!("data.{}", p.engine), format!("data.{}.sealed", p.engine)] {
    let old = dir.join(old);
    if old.is_dir() {
      std::fs::remove_dir_all(&old)?;
    } else if old.is_file() {
      std::fs::remove_file(&old)?;
    }
  }
  if old_data.exists() {
    if let (true, Some(k)) = (encrypts, key.clone()) {
      let i = id.to_string();
      tokio::task::spawn_blocking(move || seal_data(&i, &k)).await??;
      std::fs::rename(dir.join("data.sealed"), dir.join(format!("data.{}.sealed", p.engine)))?;
    } else {
      std::fs::rename(&old_data, dir.join(format!("data.{}", p.engine)))?;
    }
  }
  {
    let mut store = STORE.write();
    let Some(p) = store.profiles.get_mut(id) else { bail!("[not_found] profile is gone") };
    p.previous_engine = Some(p.engine.clone());
    p.engine = engine_id.to_string();
    p.browser_version = version;
    p.os = summary.get("os").and_then(Value::as_str).unwrap_or("windows").to_string();
    p.fingerprint = Some(summary);
    p.updated_at = Utc::now();
    write_profile(p)?;
  }
  log_history(id, "engine", json!({ "from": p.engine, "to": engine_id }));
  if let Some(v) = carried {
    match queue_import(id, &v) {
      Ok((cookies, bookmarks)) => log_history(
        id,
        "carried",
        json!({ "cookies": cookies, "bookmarks": bookmarks, "warnings": v.get("warnings").cloned().unwrap_or(Value::Null) }),
      ),
      Err(e) => tracing::warn!(profile = id, "could not queue the carried cookies: {e:#}"),
    }
  }
  emit_changed(&[id.to_string()], &[]);
  Ok(view(&get(id)?))
}

/// File in the data folder the next launch adds cookies and bookmarks from.
pub const IMPORT_FILE: &str = "camou-import.json";

/// Queues cookies and bookmarks ({cookies, bookmarks}) for the next launch,
/// merged with any already waiting. The file sits in the data folder, so it
/// is sealed with it when the profile encrypts its data. Returns how many of
/// each are waiting.
pub(crate) fn queue_import(id: &str, add: &Value) -> Result<(usize, usize)> {
  let p = get(id)?;
  let key = key_of(id);
  let dir = profile_dir(id);
  if dir.join("data.sealed").is_file() {
    unseal_data(id, key.as_ref().ok_or_else(|| anyhow!("[locked] unlock the profile first"))?)?;
  }
  let file = data_dir(id).join(IMPORT_FILE);
  let mut current: Value = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_else(|| json!({}));
  let mut counts = [0usize; 2];
  for (i, k) in ["cookies", "bookmarks"].into_iter().enumerate() {
    let mut list = current.get(k).and_then(Value::as_array).cloned().unwrap_or_default();
    list.extend(add.get(k).and_then(Value::as_array).cloned().unwrap_or_default());
    counts[i] = list.len();
    current[k] = Value::Array(list);
  }
  paths::write_atomic(&file, &serde_json::to_vec(&current)?)?;
  if let (true, Some(k)) = (p.lock.as_ref().is_some_and(|l| l.encrypt_data), key) {
    seal_data(id, &k)?;
  }
  Ok((counts[0], counts[1]))
}

/* ------------------------------------------------------------ clone */

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CloneInput {
  pub id: String,
  pub count: u32,
  pub name_pattern: String,
  /// Copy the browser data (cookies, logins, history) too.
  pub copy_data: bool,
  /// Draw a new fingerprint for each copy (two profiles with one
  /// fingerprint can be linked by sites).
  pub new_fingerprint: bool,
  pub job_id: Option<String>,
}

pub async fn clone_profile(input: CloneInput) -> Result<JobResult> {
  check_id(&input.id)?;
  let src = get(&input.id)?;
  require_unlocked(&src)?;
  if input.copy_data {
    require_idle(&src)?;
  }
  let count = input.count.clamp(1, 100);
  let job_id = input.job_id.clone().unwrap_or_else(new_id);
  let key = KEYS.lock().get(&src.id).cloned();
  let src_dir = profile_dir(&src.id);
  let _busy = if input.copy_data { Some(BusyGuard::take(&[src.id.clone()])?) } else { None };
  let mut ids = Vec::new();
  let mut error = None;
  let mut cancelled = false;
  emit_job(json!({ "jobId": job_id, "kind": "clone", "done": 0, "total": count, "failed": 0 }));
  for i in 0..count {
    if take_cancelled(&job_id) {
      cancelled = true;
      break;
    }
    let id = new_id();
    let staging = paths::get().profiles_dir.join(format!(".creating-{id}"));
    std::fs::create_dir_all(&staging)?;
    let step = async {
      let summary = if input.new_fingerprint {
        Some(draw_fingerprint(&src.engine, &src.os, &src.settings(), &staging).await?)
      } else {
        let fp = src_dir.join("fingerprint.json");
        if fp.exists() {
          std::fs::copy(&fp, staging.join("fingerprint.json"))?;
        }
        None
      };
      if input.copy_data {
        let (from, to) = (src_dir.clone(), staging.clone());
        tokio::task::spawn_blocking(move || -> Result<()> {
          zipdir::copy_dir(&from.join("data"), &to.join("data"), &zipdir::skip_volatile)?;
          if from.join("data.sealed").is_file() {
            std::fs::copy(from.join("data.sealed"), to.join("data.sealed"))?;
          }
          Ok(())
        })
        .await??;
      }
      Ok::<_, anyhow::Error>(summary)
    };
    let summary = match step.await {
      Ok(s) => s,
      Err(e) => {
        let _ = std::fs::remove_dir_all(&staging);
        error = Some(e.to_string());
        break;
      }
    };
    let mut p = src.clone();
    p.id = id.clone();
    p.name = if input.name_pattern.trim().is_empty() {
      if count == 1 {
        format!("{} (copy)", src.name)
      } else {
        format!("{} (copy {})", src.name, i + 1)
      }
    } else {
      make_name(&input.name_pattern, &src.name, i + 1, count, count)
    };
    if let Some(s) = summary {
      p.os = s.get("os").and_then(Value::as_str).unwrap_or(&src.os).to_string();
      p.fingerprint = Some(s);
    }
    let now = Utc::now();
    p.created_at = now;
    p.updated_at = now;
    p.last_opened_at = None;
    p.open_count = 0;
    p.run_seconds = 0;
    p.traffic_requests = 0;
    p.traffic_bytes = 0;
    p.deleted_at = None;
    std::fs::rename(&staging, profile_dir(&id))?;
    if let Some(k) = &key {
      KEYS.lock().insert(id.clone(), k.clone());
    }
    {
      let mut store = STORE.write();
      p.order = next_order(&store);
      write_profile(&p)?;
      store.profiles.insert(id.clone(), p);
    }
    log_history(&id, "cloned", json!({ "from": src.id, "fromName": src.name, "data": input.copy_data }));
    ids.push(id.clone());
    emit_changed(&[id], &[]);
    emit_job(json!({ "jobId": job_id, "kind": "clone", "done": i + 1, "total": count, "failed": 0 }));
  }
  take_cancelled(&job_id);
  emit_job(json!({ "jobId": job_id, "kind": "clone", "done": ids.len(), "total": count, "failed": usize::from(error.is_some()), "finished": true, "cancelled": cancelled, "error": error }));
  if ids.is_empty() {
    if let Some(e) = &error {
      bail!("{e}");
    }
  }
  Ok(JobResult { job_id, ids, failed: usize::from(error.is_some()), cancelled, error })
}

/* ------------------------------------------------------------ trash */

pub fn trash(ids: &[String]) -> Result<BulkResult> {
  let mut result = BulkResult::default();
  {
    let mut store = STORE.write();
    for id in ids {
      let Some(p) = store.profiles.get_mut(id) else { continue };
      if is_running(id) || BUSY.lock().contains(id) {
        result.skipped.push(id.clone());
        continue;
      }
      if p.deleted_at.is_none() {
        p.deleted_at = Some(Utc::now());
        write_profile(p)?;
        result.updated.push(id.clone());
      }
    }
  }
  for id in &result.updated {
    log_history(id, "trashed", Value::Null);
  }
  emit_changed(&result.updated, &[]);
  Ok(result)
}

pub fn restore(ids: &[String]) -> Result<BulkResult> {
  let mut result = BulkResult::default();
  {
    let mut store = STORE.write();
    for id in ids {
      let Some(p) = store.profiles.get_mut(id) else { continue };
      if p.deleted_at.take().is_some() {
        write_profile(p)?;
        result.updated.push(id.clone());
      }
    }
  }
  for id in &result.updated {
    log_history(id, "restored", Value::Null);
  }
  emit_changed(&result.updated, &[]);
  Ok(result)
}

/// Gone for good: the folder is renamed first, so a crash halfway never
/// leaves half a profile that still loads.
pub fn delete_permanently(ids: &[String]) -> Result<BulkResult> {
  let mut result = BulkResult::default();
  let mut doomed = Vec::new();
  {
    let mut store = STORE.write();
    for id in ids {
      if !store.profiles.contains_key(id) {
        continue;
      }
      if is_running(id) || BUSY.lock().contains(id) {
        result.skipped.push(id.clone());
        continue;
      }
      let dir = profile_dir(id);
      let gone = paths::get().profiles_dir.join(format!(".deleting-{id}"));
      if dir.exists() {
        if let Err(e) = std::fs::rename(&dir, &gone) {
          tracing::warn!(profile = %id, "could not delete: {e}");
          result.skipped.push(id.clone());
          continue;
        }
        doomed.push(gone);
      }
      store.profiles.remove(id);
      KEYS.lock().remove(id);
      result.updated.push(id.clone());
    }
  }
  emit_changed(&[], &result.updated);
  std::thread::spawn(move || {
    for dir in doomed {
      if let Err(e) = std::fs::remove_dir_all(&dir) {
        tracing::warn!(dir = %dir.display(), "could not remove a deleted profile's folder: {e}");
      }
    }
  });
  Ok(result)
}

pub fn empty_trash() -> Result<BulkResult> {
  let ids: Vec<String> = STORE.read().profiles.values().filter(|p| p.deleted_at.is_some()).map(|p| p.id.clone()).collect();
  delete_permanently(&ids)
}

/// Delete profiles that have sat in the trash longer than `days` (0: never).
pub fn purge_trash(days: u32) -> Result<usize> {
  if days == 0 {
    return Ok(0);
  }
  let cutoff = Utc::now() - chrono::Duration::days(days as i64);
  let ids: Vec<String> = STORE
    .read()
    .profiles
    .values()
    .filter(|p| p.deleted_at.is_some_and(|d| d < cutoff))
    .map(|p| p.id.clone())
    .collect();
  Ok(delete_permanently(&ids)?.updated.len())
}

/* ------------------------------------------------------------ lock */

fn key_for(p: &Profile, password: Option<&str>) -> Result<SecretKey> {
  if let Some(k) = KEYS.lock().get(&p.id) {
    return Ok(k.clone());
  }
  let lock = p.lock.as_ref().ok_or_else(|| anyhow!("[bad_request] not locked"))?;
  let pw = password.filter(|s| !s.is_empty()).ok_or_else(|| coded("password_required", "enter the profile password"))?;
  secure::unlock(pw, &lock.salt, &lock.check)?.ok_or_else(|| coded("wrong_password", "wrong password"))
}

pub async fn unlock(id: &str, password: String) -> Result<Value> {
  check_id(id)?;
  let p = get(id)?;
  if p.lock.is_none() || !is_sealed(&p) {
    return Ok(view(&p));
  }
  let id_owned = id.to_string();
  let (key, secrets) = tokio::task::spawn_blocking(move || -> Result<_> {
    let key = key_for(&p, Some(&password))?;
    let secrets = read_secrets(&id_owned, &key)?;
    Ok((key, secrets))
  })
  .await??;
  KEYS.lock().insert(id.to_string(), key);
  if let Some(p) = STORE.write().profiles.get_mut(id) {
    p.put_secrets(secrets);
  }
  log_history(id, "unlocked", Value::Null);
  launcher::reseal_leftover(id).await;
  emit_changed(&[id.to_string()], &[]);
  Ok(view(&get(id)?))
}

/// Forget the key: the profile is locked again until the password is given.
pub fn lock_now(ids: &[String]) -> Result<()> {
  let mut changed = Vec::new();
  {
    let mut store = STORE.write();
    for id in ids {
      let Some(p) = store.profiles.get_mut(id) else { continue };
      if p.lock.is_none() || is_running(id) {
        continue;
      }
      if KEYS.lock().remove(id).is_some() {
        p.take_secrets();
        changed.push(id.clone());
      }
    }
  }
  emit_changed(&changed, &[]);
  Ok(())
}

pub fn lock_all() -> Result<()> {
  let ids: Vec<String> = KEYS.lock().keys().cloned().collect();
  lock_now(&ids)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PasswordInput {
  pub id: String,
  /// Needed when the profile is locked and not unlocked yet.
  pub current: Option<String>,
  /// None or empty: remove the password.
  pub password: Option<String>,
  pub hint: String,
  pub encrypt_data: bool,
}

/// Set, change or remove a profile's password, and encrypt or decrypt its
/// browser data to match.
pub async fn set_password(input: PasswordInput) -> Result<Value> {
  check_id(&input.id)?;
  let p = get(&input.id)?;
  require_idle(&p)?;
  let _busy = BusyGuard::take(&[p.id.clone()])?;
  let id = p.id.clone();
  let job = tokio::task::spawn_blocking(move || -> Result<()> {
    let old_key = if p.lock.is_some() { Some(key_for(&p, input.current.as_deref())?) } else { None };
    // Make sure the secrets are in memory before the file changes.
    if let Some(k) = &old_key {
      if is_sealed(&p) {
        let secrets = read_secrets(&p.id, k)?;
        KEYS.lock().insert(p.id.clone(), k.clone());
        if let Some(sp) = STORE.write().profiles.get_mut(&p.id) {
          sp.put_secrets(secrets);
        }
      }
    }
    let dir = profile_dir(&p.id);
    let sealed_data = dir.join("data.sealed").is_file();
    let new_pw = input.password.as_deref().map(str::trim).filter(|s| !s.is_empty());
    match new_pw {
      None => {
        if sealed_data {
          unseal_data(&p.id, old_key.as_ref().expect("sealed data implies a lock"))?;
        }
        let mut store = STORE.write();
        let sp = store.profiles.get_mut(&p.id).ok_or_else(|| anyhow!("profile is gone"))?;
        sp.lock = None;
        sp.updated_at = Utc::now();
        KEYS.lock().remove(&p.id);
        write_profile(sp)?;
        let _ = std::fs::remove_file(dir.join("secrets.enc"));
        drop(store);
        log_history(&p.id, "password_removed", Value::Null);
      }
      Some(pw) => {
        if sealed_data {
          unseal_data(&p.id, old_key.as_ref().expect("sealed data implies a lock"))?;
        }
        let (salt, check, key) = secure::new_lock(pw)?;
        {
          let mut store = STORE.write();
          let sp = store.profiles.get_mut(&p.id).ok_or_else(|| anyhow!("profile is gone"))?;
          sp.lock = Some(LockInfo { salt, check, hint: input.hint.trim().chars().take(200).collect(), encrypt_data: input.encrypt_data });
          sp.updated_at = Utc::now();
          KEYS.lock().insert(p.id.clone(), key.clone());
          write_profile(sp)?;
        }
        forget_totp_labels(&p.id);
        if input.encrypt_data {
          seal_data(&p.id, &key)?;
        }
        log_history(&p.id, if old_key.is_some() { "password_changed" } else { "password_set" }, json!({ "encryptData": input.encrypt_data }));
      }
    }
    Ok(())
  });
  job.await??;
  emit_changed(&[id.clone()], &[]);
  Ok(view(&get(&id)?))
}

/// Encrypt the browser data folder into data.sealed and remove the folder.
pub fn seal_data(id: &str, key: &SecretKey) -> Result<()> {
  let dir = profile_dir(id);
  let data = dir.join("data");
  if !data.exists() {
    return Ok(());
  }
  let tmp_zip = paths::get().temp_dir.join(format!("seal-{id}.zip"));
  let result = (|| -> Result<()> {
    {
      let f = paths::create_private(&tmp_zip)?;
      let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(f));
      zipdir::add_dir(&mut zip, &data, "", &zipdir::skip_volatile, false)?;
      zip.finish()?;
    }
    let out_tmp = dir.join("data.sealed.tmp");
    {
      let mut r = std::io::BufReader::new(std::fs::File::open(&tmp_zip)?);
      let mut w = std::io::BufWriter::new(paths::create_private(&out_tmp)?);
      w.write_all(SEALED_MAGIC)?;
      secure::encrypt_stream(key, &mut r, &mut w)?;
      w.flush()?;
      w.get_ref().sync_all()?;
    }
    std::fs::rename(&out_tmp, dir.join("data.sealed"))?;
    std::fs::remove_dir_all(&data)?;
    Ok(())
  })();
  let _ = std::fs::remove_file(&tmp_zip);
  let _ = std::fs::remove_file(dir.join("data.sealed.tmp"));
  result.with_context(|| format!("encrypting the data of {id}"))
}

/// Decrypt data.sealed back into the data folder.
pub fn unseal_data(id: &str, key: &SecretKey) -> Result<()> {
  let dir = profile_dir(id);
  let sealed = dir.join("data.sealed");
  if !sealed.is_file() {
    return Ok(());
  }
  let tmp_zip = paths::get().temp_dir.join(format!("unseal-{id}.zip"));
  let staging = dir.join("data.unsealing");
  let result = (|| -> Result<()> {
    {
      let mut r = std::io::BufReader::new(std::fs::File::open(&sealed)?);
      let mut magic = [0u8; 8];
      std::io::Read::read_exact(&mut r, &mut magic)?;
      if &magic != SEALED_MAGIC {
        bail!("data.sealed is not an encrypted data folder");
      }
      let mut w = std::io::BufWriter::new(paths::create_private(&tmp_zip)?);
      secure::decrypt_stream(key, &mut r, &mut w)?;
      w.flush()?;
    }
    let _ = std::fs::remove_dir_all(&staging);
    let mut zip = zip::ZipArchive::new(std::fs::File::open(&tmp_zip)?)?;
    zipdir::extract_prefix(&mut zip, "", &staging)?;
    let data = dir.join("data");
    if data.exists() {
      std::fs::remove_dir_all(&data)?;
    }
    std::fs::rename(&staging, &data)?;
    std::fs::remove_file(&sealed)?;
    Ok(())
  })();
  let _ = std::fs::remove_file(&tmp_zip);
  let _ = std::fs::remove_dir_all(&staging);
  result.with_context(|| format!("decrypting the data of {id}"))
}

/// Mark a profile open or closed (the launcher keeps this current).
pub fn set_running(id: &str, running: bool) {
  if running {
    RUNNING.lock().insert(id.to_string());
  } else {
    RUNNING.lock().remove(id);
  }
  emit_changed(&[id.to_string()], &[]);
}

/// The unlocked key of a profile, for launching.
pub fn key_of(id: &str) -> Option<SecretKey> {
  KEYS.lock().get(id).cloned()
}

/* ------------------------------------------------------------ TOTP */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpCode {
  pub id: String,
  pub label: String,
  pub issuer: String,
  pub code: String,
  pub remaining: u32,
  pub period: u32,
}

pub fn totp_add(id: &str, input: &str, label: &str) -> Result<Value> {
  check_id(id)?;
  let spec = secure::parse_totp(input, label).map_err(|e| coded("bad_totp", e))?;
  {
    let mut store = STORE.write();
    let p = store.profiles.get_mut(id).ok_or_else(|| coded("not_found", "no such profile"))?;
    require_unlocked(p)?;
    if p.totp.len() >= 50 {
      bail!("[bad_request] a profile keeps at most 50 codes");
    }
    p.totp.push(TotpEntry {
      id: new_id(),
      label: spec.label.chars().take(100).collect(),
      issuer: spec.issuer.chars().take(100).collect(),
      secret: spec.secret,
      algorithm: spec.algorithm,
      digits: spec.digits,
      period: spec.period,
    });
    p.updated_at = Utc::now();
    write_profile(p)?;
  }
  // Without the account's name: the History is plain on disk and readable
  // without the profile's password, the 2FA list is not.
  log_history(id, "totp_added", Value::Null);
  emit_changed(&[id.to_string()], &[]);
  Ok(view(&get(id)?))
}

pub fn totp_remove(id: &str, entry: &str) -> Result<Value> {
  check_id(id)?;
  {
    let mut store = STORE.write();
    let p = store.profiles.get_mut(id).ok_or_else(|| coded("not_found", "no such profile"))?;
    require_unlocked(p)?;
    p.totp.retain(|t| t.id != entry);
    p.updated_at = Utc::now();
    write_profile(p)?;
  }
  emit_changed(&[id.to_string()], &[]);
  Ok(view(&get(id)?))
}

pub fn totp_codes(id: &str) -> Result<Vec<TotpCode>> {
  check_id(id)?;
  let p = get(id)?;
  require_unlocked(&p)?;
  let now = Utc::now().timestamp().max(0) as u64;
  p.totp
    .iter()
    .map(|t| {
      let (code, remaining) = secure::totp_code(&t.secret, &t.algorithm, t.digits, t.period, now)?;
      Ok(TotpCode { id: t.id.clone(), label: t.label.clone(), issuer: t.issuer.clone(), code, remaining, period: t.period })
    })
    .collect()
}

/* ------------------------------------------------------------ data */

pub async fn data_usage(id: &str) -> Result<Value> {
  check_id(id)?;
  let p = get(id)?;
  let dir = profile_dir(id);
  let sealed = dir.join("data.sealed");
  if sealed.is_file() {
    let size = sealed.metadata()?.len();
    return Ok(json!({ "total": size, "sealed": true }));
  }
  let params = json!({ "engine": p.engine, "dir": data_dir(id), "downloadsDir": downloads_dir(id) });
  let mut v = engine::get()
    .call("profileData.usage", params, Duration::from_secs(120))
    .await
    .map_err(|e| anyhow!(e))?;
  if let Value::Object(o) = &mut v {
    o.insert("profileTotal".into(), json!(zipdir::dir_size(&dir)));
  }
  Ok(v)
}

/// Delete kinds of browser data (cookies, history, ...) now.
pub async fn clear_data(id: &str, kinds: Vec<String>) -> Result<Value> {
  check_id(id)?;
  let p = get(id)?;
  require_unlocked(&p)?;
  require_idle(&p)?;
  let kinds: Vec<String> = kinds.into_iter().filter(|k| CLEAR_KINDS.contains(&k.as_str())).collect();
  if kinds.is_empty() {
    return Ok(json!({ "freed": 0, "removed": 0 }));
  }
  let _busy = BusyGuard::take(&[id.to_string()])?;
  let key = key_of(id);
  let sealed = profile_dir(id).join("data.sealed").is_file();
  if sealed {
    let (i, k) = (id.to_string(), key.clone().ok_or_else(|| coded("locked", "unlock the profile first"))?);
    tokio::task::spawn_blocking(move || unseal_data(&i, &k)).await??;
  }
  let params = json!({ "engine": p.engine, "dir": data_dir(id), "downloadsDir": downloads_dir(id), "kinds": kinds });
  let result = engine::get().call("profileData.clear", params, Duration::from_secs(300)).await.map_err(|e| anyhow!(e));
  if sealed {
    let (i, k) = (id.to_string(), key.expect("checked above"));
    tokio::task::spawn_blocking(move || seal_data(&i, &k)).await??;
  }
  let result = result?;
  log_history(id, "data_cleared", json!({ "kinds": kinds }));
  Ok(result)
}

pub fn screenshot(id: &str) -> Result<Option<String>> {
  check_id(id)?;
  let file = profile_dir(id).join("screenshot.jpg");
  match std::fs::read(&file) {
    Ok(bytes) => Ok(Some(format!("data:image/jpeg;base64,{}", secure::b64(&bytes)))),
    Err(_) => Ok(None),
  }
}

/* ------------------------------------------------------------ library */

pub fn mutate_library<T>(f: impl FnOnce(&mut Library, &mut BTreeMap<String, Profile>) -> Result<(T, Vec<String>)>) -> Result<T> {
  let (out, touched) = {
    let mut store = STORE.write();
    let Store { profiles, library } = &mut *store;
    let (out, touched) = f(library, profiles)?;
    library.sanitize();
    save_library(library)?;
    for id in &touched {
      if let Some(p) = profiles.get(id) {
        write_profile(p)?;
      }
    }
    (out, touched)
  };
  emit_library();
  emit_changed(&touched, &[]);
  Ok(out)
}

/// For archive imports: add a profile read from elsewhere.
pub(crate) fn insert_imported(mut p: Profile, key: Option<SecretKey>) -> Result<String> {
  let mut store = STORE.write();
  if let Some(k) = key {
    KEYS.lock().insert(p.id.clone(), k);
  }
  p.order = next_order(&store);
  let mut s = p.settings();
  validate_refs(&mut s, &store.library);
  p.group_id = s.group_id;
  p.status_id = s.status_id;
  // Imported profiles are this account's own unless filed in a team's folder.
  p.team = None;
  follow_group(&mut p, &store.library);
  if store.library.learn_tags(&p.tags) {
    save_library(&store.library)?;
  }
  write_profile(&p)?;
  let id = p.id.clone();
  store.profiles.insert(id.clone(), p);
  Ok(id)
}

pub(crate) fn store_read() -> parking_lot::RwLockReadGuard<'static, Store> {
  STORE.read()
}

pub(crate) fn emit_all_changed(ids: &[String]) {
  emit_library();
  emit_changed(ids, &[]);
}

pub(crate) fn busy_guard(ids: &[String]) -> Result<impl Drop> {
  BusyGuard::take(ids)
}

pub(crate) fn require_unlocked_pub(p: &Profile) -> Result<()> {
  require_unlocked(p)
}

pub(crate) fn fresh_id() -> String {
  new_id()
}

pub(crate) fn reload() -> Result<()> {
  KEYS.lock().clear();
  load()?;
  if let Some(app) = app() {
    let _ = app.emit(CHANGED_EVENT, json!({ "reset": true, "upserted": list(), "removed": [] }));
  }
  emit_library();
  Ok(())
}

pub(crate) fn replace_library(lib: Library) -> Result<()> {
  let mut store = STORE.write();
  store.library = lib;
  store.library.sanitize();
  save_library(&store.library)
}

/* ------------------------------------------------------------ sync */

/// path -> (size, modified, parsed).
type JsonCache = HashMap<String, (u64, std::time::SystemTime, Value)>;
static FP_CACHE: Lazy<Mutex<JsonCache>> = Lazy::new(|| Mutex::new(HashMap::new()));

/// A small JSON file, read again only when it changed.
fn cached_json(path: &Path) -> Value {
  let key = path.to_string_lossy().into_owned();
  let Ok(meta) = std::fs::metadata(path) else {
    FP_CACHE.lock().remove(&key);
    return Value::Null;
  };
  let stamp = (meta.len(), meta.modified().unwrap_or(std::time::UNIX_EPOCH));
  if let Some((len, at, v)) = FP_CACHE.lock().get(&key) {
    if (*len, *at) == stamp {
      return v.clone();
    }
  }
  let v: Value = std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
  FP_CACHE.lock().insert(key, (stamp.0, stamp.1, v.clone()));
  v
}

/// Every profile as it is on disk (a locked one without its secrets, which
/// go as secrets.enc, still encrypted with the profile's password): id,
/// group, body.
/// Every profile as sync sends it: (id, group, team, body).
pub fn sync_list() -> Vec<(String, String, Option<String>, Value)> {
  let store = STORE.read();
  store
    .profiles
    .values()
    .map(|p| {
      let mut disk = p.clone();
      if disk.lock.is_some() {
        disk.take_secrets();
      }
      let dir = profile_dir(&p.id);
      let secrets = if p.lock.is_some() { std::fs::read(dir.join("secrets.enc")).ok().map(|b| secure::b64(&b)) } else { None };
      let body = json!({ "profile": disk, "fingerprint": cached_json(&dir.join("fingerprint.json")), "secrets": secrets });
      (p.id.clone(), p.group_id.clone().unwrap_or_default(), p.team.clone(), body)
    })
    .collect()
}

/// What each person keeps of a team's profile: when they last opened it, how
/// long, pinned and sorted (J2). The team's numbers come from the server.
pub const TEAM_LOCAL_FIELDS: &[&str] = &["lastOpenedAt", "openCount", "runSeconds", "trafficRequests", "trafficBytes", "pinned", "order", "updatedAt"];

/// Profiles from another device. Returns ids that wait (deleting one that
/// is open here happens after it closes).
pub fn sync_apply(upserts: Vec<(String, Value)>, removes: &[String], team: Option<&str>) -> Result<Vec<String>> {
  let mut changed = Vec::new();
  for (id, body) in upserts {
    if check_id(&id).is_err() {
      continue;
    }
    let mut p: Profile = match serde_json::from_value(body["profile"].clone()) {
      Ok(p) => p,
      Err(e) => {
        tracing::warn!(profile = %id, "skipped a synced profile that does not read: {e}");
        continue;
      }
    };
    p.id = id.clone();
    p.team = team.map(str::to_string);
    if team.is_some() {
      // A team's profile: this person's own counters and order stay.
      let store = STORE.read();
      match store.profiles.get(&id) {
        Some(old) => {
          p.last_opened_at = old.last_opened_at;
          p.open_count = old.open_count;
          p.run_seconds = old.run_seconds;
          p.traffic_requests = old.traffic_requests;
          p.traffic_bytes = old.traffic_bytes;
          p.pinned = old.pinned;
          p.order = old.order;
          p.updated_at = old.updated_at.max(p.updated_at);
        }
        None => {
          p.order = next_order(&store);
          p.updated_at = Utc::now();
        }
      }
    }
    sanitize_profile(&mut p);
    let dir = profile_dir(&id);
    std::fs::create_dir_all(&dir)?;
    if body["fingerprint"].is_object() {
      paths::write_atomic(&dir.join("fingerprint.json"), &serde_json::to_vec_pretty(&body["fingerprint"])?)?;
    }
    match body["secrets"].as_str().and_then(|s| secure::unb64(s).ok()) {
      Some(bytes) => paths::write_atomic(&dir.join("secrets.enc"), &bytes)?,
      None => {
        let _ = std::fs::remove_file(dir.join("secrets.enc"));
      }
    }
    if p.lock.is_some() {
      p.take_secrets();
      // Unlocked here: keep it unlocked with the secrets from the other side.
      let key = KEYS.lock().get(&id).cloned();
      if let Some(key) = key {
        match read_secrets(&id, &key) {
          Ok(s) => p.put_secrets(s),
          // The password changed elsewhere: lock it here too.
          Err(_) => {
            KEYS.lock().remove(&id);
          }
        }
      }
    } else {
      KEYS.lock().remove(&id);
    }
    {
      let mut store = STORE.write();
      if store.library.learn_tags(&p.tags) {
        save_library(&store.library)?;
      }
      let disk = {
        let mut d = p.clone();
        if d.lock.is_some() {
          d.take_secrets();
        }
        d
      };
      paths::write_atomic(&dir.join("profile.json"), &crate::vault::to_vec_sealed(&disk, PROFILE_SECRETS)?)?;
      store.profiles.insert(id.clone(), p);
    }
    changed.push(id);
  }
  let mut waiting = Vec::new();
  let mut gone = Vec::new();
  for id in removes {
    if is_running(id) || BUSY.lock().contains(id) {
      waiting.push(id.clone());
    } else if STORE.read().profiles.contains_key(id) {
      gone.push(id.clone());
    }
  }
  if !gone.is_empty() {
    let r = delete_permanently(&gone)?;
    waiting.extend(r.skipped);
  }
  emit_changed(&changed, &[]);
  Ok(waiting)
}

/// The account is no longer in `team`: its profiles and folders go from this
/// device. False while one of them is open (tried again later).
pub fn forget_team(team: &str) -> Result<(bool, usize)> {
  let ids: Vec<String> = STORE.read().profiles.values().filter(|p| p.team.as_deref() == Some(team)).map(|p| p.id.clone()).collect();
  let open: Vec<&String> = ids.iter().filter(|id| is_running(id) || BUSY.lock().contains(*id)).collect();
  if !open.is_empty() {
    return Ok((false, 0));
  }
  let r = delete_permanently(&ids)?;
  let t = team.to_string();
  mutate_library(move |lib, _| {
    lib.groups.retain(|g| g.team.as_deref() != Some(t.as_str()));
    Ok(((), Vec::new()))
  })?;
  Ok((r.skipped.is_empty(), ids.len() - r.skipped.len()))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn names_for_bulk_create() {
    assert_eq!(make_name("", "Shop", 1, 1, 1), "Shop");
    assert_eq!(make_name("", "Shop", 3, 10, 10), "Shop 3");
    assert_eq!(make_name("{name}-{0n}", "Shop", 7, 120, 120), "Shop-007");
    assert_eq!(make_name("Acc {n}", "", 2, 5, 5), "Acc 2");
    assert_eq!(make_name("Fixed", "", 2, 5, 5), "Fixed 2");
    assert_eq!(make_name("", " ", 1, 1, 1), "Profile");
  }

  #[test]
  fn merge_is_deep_and_null_removes() {
    let mut v = json!({ "a": { "b": 1, "c": 2 }, "d": 1 });
    merge(&mut v, json!({ "a": { "b": 5, "c": null }, "d": null, "e": [1] }));
    assert_eq!(v, json!({ "a": { "b": 5 }, "e": [1] }));
  }

  #[test]
  fn a_patch_replaces_the_fingerprint_overrides_whole() {
    let mut v = json!({ "name": "a", "fingerprintOptions": { "canvasNoise": true, "overrides": { "navigator.hardwareConcurrency": 3, "webGl:vendor": "X" } } });
    // The form sends its whole set: a key it left out is cleared.
    merge_profile(&mut v, json!({ "fingerprintOptions": { "canvasNoise": true, "overrides": { "webGl:vendor": "Y", "screen.width": null } } }));
    assert_eq!(v["fingerprintOptions"], json!({ "canvasNoise": true, "overrides": { "webGl:vendor": "Y" } }));
    // Other options still merge key by key, and a patch without overrides keeps them.
    merge_profile(&mut v, json!({ "fingerprintOptions": { "blockWebgl": true } }));
    assert_eq!(v["fingerprintOptions"], json!({ "canvasNoise": true, "blockWebgl": true, "overrides": { "webGl:vendor": "Y" } }));
    merge_profile(&mut v, json!({ "fingerprintOptions": { "overrides": null } }));
    assert_eq!(v["fingerprintOptions"], json!({ "canvasNoise": true, "blockWebgl": true }));
  }

  #[test]
  fn a_patch_replaces_the_profile_prefs_whole() {
    let mut v = json!({ "fingerprintOptions": { "extraPrefs": { "a.b": 1, "c.d": true }, "extraArgs": ["--x", "--y"] } });
    merge_profile(&mut v, json!({ "fingerprintOptions": { "extraPrefs": { "c.d": false }, "extraArgs": ["--y"] } }));
    assert_eq!(v["fingerprintOptions"], json!({ "extraPrefs": { "c.d": false }, "extraArgs": ["--y"] }));
    // Cleared in the form: sent as null.
    merge_profile(&mut v, json!({ "fingerprintOptions": { "extraPrefs": null, "extraArgs": null } }));
    assert_eq!(v["fingerprintOptions"], json!({}));
  }

  #[test]
  fn history_loses_the_2fa_account_names_older_versions_wrote() {
    let old = concat!(
      r#"{"at":"2026-01-01T00:00:00Z","kind":"created"}"#,
      "\n",
      r#"{"at":"2026-01-01T00:00:01Z","kind":"totp_added","detail":{"label":"acct@example.com"}}"#,
      "\n",
      "not json\n",
    );
    let clean = without_totp_labels(old).expect("a label to take out");
    assert!(!clean.contains("acct@example.com"), "{clean}");
    assert!(clean.contains("\"totp_added\"") && clean.contains("\"created\"") && clean.contains("not json"), "{clean}");
    assert_eq!(without_totp_labels(&clean), None);
  }
}
