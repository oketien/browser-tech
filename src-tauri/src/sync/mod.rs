//! Sync (group J1): profiles, their browser data, proxies, groups,
//! extensions, recipes, tables and settings between this user's devices,
//! through a Camou Sync server they run (sync-server/), end-to-end encrypted.
//! Teams (J2): profiles and folders shared with other accounts, each team a
//! space of its own with its own key.

pub mod account;
pub mod api;
pub mod commands;
pub mod crypto;
pub mod engine;
pub mod files;
pub mod local;
pub mod merge;
pub mod state;
pub mod shares;
pub mod teams;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::paths;
use account::Account;

pub const STATUS_EVENT: &str = "sync://status";
pub const LOCKS_EVENT: &str = "sync://locks";
pub const DEVICE_EVENT: &str = "sync://device-login";
/// A team did not take a change made here (it was put back).
pub const NOTICE_EVENT: &str = "sync://notice";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
  pub paused: bool,
  pub profiles: bool,
  pub browser_data: bool,
  pub proxies: bool,
  pub extensions: bool,
  pub automation: bool,
  pub settings: bool,
  /// Profiles that stay on this device.
  pub skip_profiles: Vec<String>,
  /// The question about profiles already here was answered.
  pub first_sync_done: bool,
}

impl Default for Config {
  fn default() -> Self {
    Self {
      paused: false,
      profiles: true,
      browser_data: true,
      proxies: true,
      extensions: true,
      automation: true,
      settings: true,
      skip_profiles: Vec::new(),
      first_sync_done: false,
    }
  }
}

pub fn dir() -> PathBuf {
  paths::get().root.join("sync")
}

static CONFIG: Lazy<RwLock<Config>> = Lazy::new(|| RwLock::new(Config::default()));
static ACCOUNT: Lazy<RwLock<Option<Account>>> = Lazy::new(|| RwLock::new(None));
static WAKE: Lazy<tokio::sync::Notify> = Lazy::new(tokio::sync::Notify::new);
/// Only one pass (or open/close step) changes the sync state at a time.
static PASS: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));
static DIRTY: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));
static DATA_GUARDS: Lazy<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = Lazy::new(|| Mutex::new(HashMap::new()));
/// Profiles this device holds the lock of (open here).
static HELD: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));
/// When the first local change since edits were last noted was made: the
/// edit time of what the next look finds changed (engine::note_edits).
static EDIT_MOMENT: Lazy<Mutex<Option<DateTime<Utc>>>> = Lazy::new(|| Mutex::new(None));
/// Profiles open on other devices: id -> who.
static REMOTE_LOCKS: Lazy<Mutex<HashMap<String, Value>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static STARTED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
  /// off, idle, syncing, offline, error, paused, signed_out.
  state: String,
  last_sync: Option<DateTime<Utc>>,
  error: Option<String>,
  /// What moves now: {kind, profile?, done, total}.
  activity: Option<Value>,
  conflicts: usize,
  pending: usize,
  /// The teams this account is in.
  teams: Vec<engine::TeamInfo>,
}

static STATUS: Lazy<Mutex<Status>> = Lazy::new(|| Mutex::new(Status { state: "off".into(), ..Default::default() }));

fn app() -> Option<&'static AppHandle> {
  crate::profiles::app()
}

pub fn config() -> Config {
  CONFIG.read().clone()
}

pub fn account() -> Option<Account> {
  ACCOUNT.read().clone()
}

fn config_file() -> PathBuf {
  dir().join("config.json")
}

pub fn save_config(c: &Config) -> anyhow::Result<()> {
  std::fs::create_dir_all(dir())?;
  paths::write_atomic(&config_file(), &serde_json::to_vec_pretty(c)?)?;
  *CONFIG.write() = c.clone();
  Ok(())
}

pub fn api_error(e: api::ApiError) -> anyhow::Error {
  if e.is("unauthorized") {
    signed_out_remotely();
  }
  e.into_anyhow()
}

/* ------------------------------------------------------------ status */

pub fn status() -> Value {
  let s = STATUS.lock().clone();
  let mut v = serde_json::to_value(&s).unwrap_or_default();
  v["account"] = account().map(|a| a.view()).unwrap_or(Value::Null);
  v["config"] = serde_json::to_value(config()).unwrap_or_default();
  v["waitingDeviceLogin"] = json!(account::device_waiting());
  v["vaultLocked"] = json!(vault_locked());
  v
}

/// Signed in on this device, but the account's key is sealed in a vault
/// that did not open: the window says so instead of asking to sign in.
fn vault_locked() -> bool {
  !crate::vault::ready() && account().is_none() && account::stored()
}

fn emit_status() {
  if let Some(app) = app() {
    let _ = app.emit(STATUS_EVENT, status());
  }
}

fn set_state(state: &str, error: Option<String>) {
  {
    let mut s = STATUS.lock();
    s.state = state.into();
    s.error = error;
    s.pending = DIRTY.lock().len();
  }
  emit_status();
}

/// The teams the server listed last.
pub fn set_teams(teams: Vec<engine::TeamInfo>) {
  let same = STATUS.lock().teams == teams;
  if !same {
    STATUS.lock().teams = teams;
    emit_status();
  }
}

pub fn teams() -> Vec<engine::TeamInfo> {
  STATUS.lock().teams.clone()
}

/// May this account make and change the folders of `team`?
pub fn team_manages(team: &str) -> bool {
  STATUS.lock().teams.iter().any(|t| t.id == team && t.manages())
}

/// A team refused a change made here: the window says so.
pub fn refused_notice(kind: &str, id: &str) {
  let name = match kind {
    "profile" | "preview" | "data" => crate::profiles::get(id).map(|p| p.name).unwrap_or_default(),
    "group" => crate::profiles::library().groups.into_iter().find(|g| g.id == id).map(|g| g.name).unwrap_or_default(),
    _ => String::new(),
  };
  if let Some(app) = app() {
    let _ = app.emit(NOTICE_EVENT, json!({ "kind": "refused", "objectKind": kind, "id": id, "name": name }));
  }
}

/// Every space this device keeps state for.
fn space_ids() -> Vec<String> {
  std::fs::read_dir(dir().join("spaces")).into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).collect()
}

/// Conflicts of every space.
pub fn all_conflicts() -> Vec<(String, state::Conflict)> {
  space_ids().into_iter().flat_map(|sp| state::load(&sp).conflicts.into_iter().map(move |c| (sp.clone(), c))).collect()
}

/// Read every space's change list from the start again.
pub fn reset_cursors() {
  for sp in space_ids() {
    let mut st = state::load(&sp);
    st.seq = 0;
    let _ = state::save(&sp, &st);
  }
}

pub fn set_activity(a: Option<Value>) {
  STATUS.lock().activity = a;
  emit_status();
}

/// Progress of one transfer, to the window at most a few times a second.
pub fn progress(label: &str) -> files::Progress {
  let label = label.to_string();
  let last = Arc::new(Mutex::new(std::time::Instant::now() - Duration::from_secs(1)));
  Arc::new(move |done, total| {
    let mut l = last.lock();
    if done < total && l.elapsed() < Duration::from_millis(300) {
      return;
    }
    *l = std::time::Instant::now();
    STATUS.lock().activity = if done >= total { None } else { Some(json!({ "kind": "transfer", "label": label, "done": done, "total": total })) };
    emit_status();
  })
}

/* ------------------------------------------------------------ hooks */

/// Something changed here: sync soon.
pub fn changed() {
  if local::APPLYING.load(Ordering::SeqCst) || !STARTED.load(Ordering::SeqCst) {
    return;
  }
  EDIT_MOMENT.lock().get_or_insert_with(Utc::now);
  if ACCOUNT.read().is_some() && !CONFIG.read().paused {
    WAKE.notify_one();
  }
}

pub fn mark_dirty(id: &str) {
  DIRTY.lock().insert(id.to_string());
}

pub fn take_dirty(id: &str) -> bool {
  DIRTY.lock().remove(id)
}

pub fn data_guard(id: &str) -> Arc<tokio::sync::Mutex<()>> {
  DATA_GUARDS.lock().entry(id.to_string()).or_default().clone()
}

pub fn held(id: &str, on: bool) {
  if on {
    HELD.lock().insert(id.to_string());
  } else {
    HELD.lock().remove(id);
  }
}

pub fn is_held(id: &str) -> bool {
  HELD.lock().contains(id)
}

/// Give what changed here since the last look its time, before the server
/// is asked (it may be out of reach). The caller holds the pass lock.
fn note_edits() {
  let at = EDIT_MOMENT.lock().take();
  if let Some(at) = at {
    engine::note_edits(at);
  }
}

fn active() -> Option<Account> {
  let a = account()?;
  let c = config();
  (!c.paused && c.profiles).then_some(a)
}

fn synced_profile(id: &str) -> bool {
  // A team's profile always syncs: the team shares it.
  crate::profiles::get(id).is_ok_and(|p| p.team.is_some()) || !config().skip_profiles.iter().any(|s| s == id)
}

/// Called by the launcher before a profile opens. Refuses when another
/// device has it open.
pub async fn before_launch(id: &str) -> anyhow::Result<()> {
  let Some(a) = active() else { return Ok(()) };
  if !synced_profile(id) {
    return Ok(());
  }
  engine::before_launch(&a, id).await
}

/// Called by the launcher once a profile closed and its data is final.
pub fn after_close(id: &str) {
  closed(id, false);
}

/// Called by the launcher when the browser did not start after the lock
/// was taken.
pub fn launch_failed(id: &str) {
  closed(id, true);
}

fn closed(id: &str, failed: bool) {
  mark_dirty(id);
  let Some(a) = active() else { return };
  if !synced_profile(id) {
    return;
  }
  let id = id.to_string();
  tauri::async_runtime::spawn(async move {
    match engine::after_close(&a, &id, failed).await {
      Ok(()) => {}
      Err(e) => {
        tracing::warn!(profile = %id, "could not send the browser data after closing: {e:#}");
        set_state(if engine::is_offline(&e) { "offline" } else { "error" }, Some(format!("{e:#}")));
      }
    }
    WAKE.notify_one();
  });
}

/// Who has a profile open elsewhere, for the window.
pub fn remote_locks() -> HashMap<String, Value> {
  REMOTE_LOCKS.lock().clone()
}

fn emit_locks() {
  if let Some(app) = app() {
    let _ = app.emit(LOCKS_EVENT, remote_locks());
  }
}

/* ------------------------------------------------------------ running */

pub fn init(_app: &AppHandle) {
  if let Some(c) = std::fs::read(config_file()).ok().and_then(|b| serde_json::from_slice::<Config>(&b).ok()) {
    *CONFIG.write() = c;
  }
  *ACCOUNT.write() = account::load();
  let sealed = state::seal_old_bases();
  if sealed > 0 {
    tracing::info!(count = sealed, "sealed older sync bases in the vault");
  }
  // Every profile's data is checked once after start.
  for id in crate::profiles::store_read().profiles.keys() {
    mark_dirty(id);
  }
  STARTED.store(true, Ordering::SeqCst);
  tauri::async_runtime::spawn(run_loop());
  tauri::async_runtime::spawn(events_loop());
  tauri::async_runtime::spawn(renew_loop());
  if ACCOUNT.read().is_some() {
    WAKE.notify_one();
  } else {
    set_state("off", None);
  }
}

pub fn signed_in(a: Account) {
  *ACCOUNT.write() = Some(a);
  engine::forget_keys();
  set_state("idle", None);
  WAKE.notify_one();
}

fn signed_out_remotely() {
  if ACCOUNT.write().take().is_some() {
    tracing::warn!("the sync server no longer accepts this device; signed out of sync");
    account::forget();
    set_state("signed_out", Some("signed out: the device was removed or the password changed".into()));
  }
}

/// Sign out here. The profiles stay; what this device knew of the server goes.
pub async fn sign_out() {
  let taken = ACCOUNT.write().take();
  if let Some(a) = taken {
    let _ = a.api().post("/logout", json!({})).await;
  }
  let _guard = PASS.lock().await;
  account::forget();
  engine::forget_keys();
  let _ = std::fs::remove_dir_all(dir().join("spaces"));
  let mut c = config();
  c.first_sync_done = false;
  let _ = save_config(&c);
  HELD.lock().clear();
  REMOTE_LOCKS.lock().clear();
  STATUS.lock().teams.clear();
  emit_locks();
  set_state("off", None);
}

pub async fn sync_now(full: bool) -> anyhow::Result<()> {
  if full {
    for id in crate::profiles::store_read().profiles.keys() {
      mark_dirty(id);
    }
  }
  one_pass(true).await
}

async fn one_pass(manual: bool) -> anyhow::Result<()> {
  let Some(a) = account() else { return Ok(()) };
  if !crate::vault::ready() {
    // Secrets still sealed in memory would go out as they are and spoil
    // every other device's copy: nothing moves until the vault opens.
    set_state("error", Some("[vault_locked] the vault is shut; sync waits until it opens".into()));
    return Ok(());
  }
  // First, while nothing else changes the sync state: an edit made offline
  // or while paused keeps the time it was made.
  {
    let _guard = PASS.lock().await;
    note_edits();
  }
  if config().paused && !manual {
    set_state("paused", None);
    return Ok(());
  }
  if !config().first_sync_done {
    if crate::profiles::store_read().profiles.is_empty() {
      // Nothing here yet: nothing to ask.
      let mut c = config();
      c.first_sync_done = true;
      save_config(&c)?;
    } else {
      // The window asks first what to do with profiles already here.
      set_state("setup", None);
      return Ok(());
    }
  }
  let _guard = PASS.lock().await;
  set_state("syncing", None);
  let mut tries = 0;
  loop {
    note_edits();
    match engine::pass(&a, false).await {
      Ok(o) => {
        if o.pulled + o.pushed > 0 {
          tracing::info!(pulled = o.pulled, pushed = o.pushed, "synced");
        }
        tries += 1;
        if o.again && tries < 3 {
          continue;
        }
        let conflicts = all_conflicts().len();
        {
          let mut s = STATUS.lock();
          s.conflicts = conflicts;
          s.last_sync = Some(Utc::now());
        }
        set_state("idle", None);
        refresh_locks(&a).await;
        return Ok(());
      }
      Err(e) => {
        let offline = engine::is_offline(&e);
        if !offline {
          tracing::warn!("sync failed: {e:#}");
        }
        if account().is_some() {
          set_state(if offline { "offline" } else { "error" }, Some(format!("{e:#}")));
        }
        return Err(e);
      }
    }
  }
}

async fn refresh_locks(a: &Account) {
  let Ok(all) = engine::spaces(a).await else { return };
  let mut m = HashMap::new();
  for ctx in all {
    let Ok(v) = ctx.api.get(&format!("/spaces/{}/locks", ctx.space)).await else { return };
    for l in v["locks"].as_array().into_iter().flatten() {
      if l["sessionId"] != json!(a.session_id) {
        m.insert(l["objectId"].as_str().unwrap_or("").to_string(), l.clone());
      }
    }
  }
  *REMOTE_LOCKS.lock() = m;
  emit_locks();
}

async fn run_loop() {
  let mut backoff = 60u64;
  loop {
    let woke = tokio::select! {
      _ = WAKE.notified() => true,
      _ = tokio::time::sleep(Duration::from_secs(backoff)) => false,
    };
    if woke {
      // Let a burst of edits settle.
      tokio::time::sleep(Duration::from_secs(2)).await;
    }
    if account().is_none() {
      backoff = 60;
      continue;
    }
    backoff = match one_pass(false).await {
      Ok(()) => 60,
      Err(_) => (backoff * 2).clamp(30, 600),
    };
  }
}

/// Keep the locks of open profiles alive. Only while the profile is open
/// here, or its data is on its way up: one closed with its data unsent
/// (offline) keeps its lock only for the lock's own life, until a pass
/// sends the data and frees it. A renewal also takes a lock again that
/// another device took over and let go, so it must not outlive the browser.
async fn renew_loop() {
  loop {
    tokio::time::sleep(Duration::from_secs(45)).await;
    let ids: Vec<String> = HELD.lock().iter().cloned().collect();
    let ids: Vec<String> = ids.into_iter().filter(|id| crate::profiles::is_running(id) || data_guard(id).try_lock().is_err()).collect();
    let Some(a) = account() else { continue };
    if ids.is_empty() {
      continue;
    }
    let Ok(all) = engine::spaces(&a).await else { continue };
    for id in ids {
      let p = crate::profiles::get(&id).ok();
      let team = p.as_ref().and_then(|p| p.team.clone());
      let folder = p.and_then(|p| p.group_id).unwrap_or_default();
      let Some(ctx) = all.iter().find(|c| c.scope() == team.as_deref()) else { continue };
      if let Err(e) = ctx.api.post(&format!("/spaces/{}/locks/{id}", ctx.space), json!({ "folder": folder })).await {
        tracing::warn!(profile = %id, "could not renew the sync lock: {e}");
      }
    }
  }
}

/// Live notices from the server: a change to pull, a profile opened elsewhere.
async fn events_loop() {
  let mut backoff = 5u64;
  loop {
    let Some(a) = account() else {
      tokio::time::sleep(Duration::from_secs(5)).await;
      continue;
    };
    match listen(&a, &mut backoff).await {
      Ok(()) => backoff = 5,
      Err(e) => {
        if e.is("unauthorized") {
          signed_out_remotely();
        }
        backoff = (backoff * 2).min(120);
      }
    }
    tokio::time::sleep(Duration::from_secs(backoff)).await;
  }
}

/// `backoff` goes back to its start once connected: a stream that ran for a
/// while and then broke (the server restarted) is retried soon.
async fn listen(a: &Account, backoff: &mut u64) -> Result<(), api::ApiError> {
  let res = a.api().events().await?;
  *backoff = 2;
  let mut stream = res.bytes_stream();
  let mut buf = String::new();
  while let Some(chunk) = stream.next().await {
    let chunk = chunk.map_err(|e| api::ApiError::Network(e.to_string()))?;
    buf.push_str(&String::from_utf8_lossy(&chunk));
    while let Some(end) = buf.find("\n\n") {
      let msg: String = buf.drain(..end + 2).collect();
      let data: String = msg.lines().filter_map(|l| l.strip_prefix("data:")).map(str::trim).collect();
      let Ok(v) = serde_json::from_str::<Value>(&data) else { continue };
      match v["type"].as_str().unwrap_or("") {
        "change" | "resync" | "spaces" | "members" | "hello" => {
          if !config().paused {
            WAKE.notify_one();
          }
        }
        "share" => shares::on_server_event(),
        "lock" => {
          let id = v["objectId"].as_str().unwrap_or("").to_string();
          match v["lock"].as_object() {
            Some(l) if l.get("sessionId") != Some(&json!(a.session_id)) => {
              REMOTE_LOCKS.lock().insert(id, Value::Object(l.clone()));
            }
            _ => {
              REMOTE_LOCKS.lock().remove(&id);
            }
          }
          emit_locks();
        }
        _ => {}
      }
    }
    if account().is_none_or(|x| x.token != a.token) {
      return Ok(());
    }
  }
  Ok(())
}
