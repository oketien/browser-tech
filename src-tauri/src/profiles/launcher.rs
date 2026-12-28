//! Opening and closing profiles (group E). The engine runs the browsers; this
//! side checks a profile before it opens, decrypts its data for the run and
//! encrypts it again after, keeps the counters and the history, and follows
//! the engine's "profile-state" events (closed by the user, crashed, hung).

use std::collections::HashMap;
use std::net::ToSocketAddrs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{anyhow, Result};
use chrono::Utc;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};

use super::*;
use crate::{engine, settings};

/// What the window shows for a running profile.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInfo {
  /// starting, running, unresponsive or closing.
  pub state: String,
  pub started_at: i64,
  /// after_close is running (it may be called twice: a kill and the close event).
  #[serde(skip)]
  pub finishing: bool,
}

/// Things the window tells the user about a running profile ("crashed").
pub const NOTICE_EVENT: &str = "profiles://notice";

static RUNS: Lazy<Mutex<HashMap<String, RunInfo>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

pub fn run_info(id: &str) -> Option<RunInfo> {
  RUNS.lock().get(id).cloned()
}

pub fn running_count() -> usize {
  RUNS.lock().len()
}

fn set_state(id: &str, state: &str, started_at: Option<i64>) {
  {
    let mut runs = RUNS.lock();
    let entry = runs
      .entry(id.to_string())
      .or_insert_with(|| RunInfo { state: String::new(), started_at: Utc::now().timestamp_millis(), finishing: false });
    entry.state = state.to_string();
    if let Some(t) = started_at {
      entry.started_at = t;
    }
  }
  set_running(id, true);
}

/// Follow the engine's events. Called once at startup.
pub fn init() {
  engine::get().on_event(|event| {
    match event.get("type").and_then(Value::as_str) {
      Some("profile-state") => on_state(event.clone()),
      Some("engine-exit") => on_engine_exit(),
      // A new preview picture: the window reloads it.
      // The exit changed while it ran (rotation): kept in its history.
      Some("profile-rotated") => {
        if let Some(id) = event.get("id").and_then(Value::as_str).filter(|id| valid_id(id)) {
          super::log_history(id, "rotated", json!({ "proxy": event["proxy"], "link": event["link"] }));
        }
      }
      Some("profile-preview") => {
        if let Some(id) = event.get("id").and_then(Value::as_str) {
          if valid_id(id) {
            emit_changed(&[id.to_string()], &[]);
          }
        }
      }
      _ => {}
    }
  });
}

fn on_state(event: Value) {
  let Some(id) = event.get("id").and_then(Value::as_str).map(str::to_string) else { return };
  let state = event.get("state").and_then(Value::as_str).unwrap_or("");
  match state {
    "starting" | "running" | "unresponsive" | "closing" => {
      // "starting" is set by launch() itself; an event for a profile not
      // being opened from here (stale) is ignored.
      if RUNS.lock().get(&id).is_some_and(|r| !r.finishing) {
        set_state(&id, state, event.get("startedAt").and_then(Value::as_i64));
        if state == "unresponsive" {
          log_history(&id, "unresponsive", json!({}));
          notify_window(&id, "unresponsive", None);
        }
      }
    }
    "closed" | "crashed" => {
      // A launch that failed comes back as an error from profile.launch; its
      // own cleanup runs there.
      if event.get("error").is_some() {
        return;
      }
      let secs = event.get("runSeconds").and_then(Value::as_u64).unwrap_or(0);
      let reason = event.get("reason").and_then(Value::as_str).map(str::to_string);
      let crashed = state == "crashed";
      let requests = event.pointer("/traffic/requests").and_then(Value::as_u64).unwrap_or(0);
      let bytes = event.pointer("/traffic/bytes").and_then(Value::as_u64).unwrap_or(0);
      let _ = update(&id, |p| {
        p.traffic_requests += requests;
        p.traffic_bytes += bytes;
      });
      tauri::async_runtime::spawn(async move { after_close(&id, secs, crashed, reason).await });
    }
    _ => {}
  }
}

/// The engine stopped: every browser it ran went with it.
fn on_engine_exit() {
  let ids: Vec<(String, i64)> = RUNS.lock().iter().map(|(id, r)| (id.clone(), r.started_at)).collect();
  for (id, started) in ids {
    let secs = ((Utc::now().timestamp_millis() - started) / 1000).max(0) as u64;
    tauri::async_runtime::spawn(async move { after_close(&id, secs, true, Some("engine stopped".into())).await });
  }
}

/// Everything after a browser is gone: counters, history, clearing what the
/// profile clears on close, encrypting the data again.
async fn after_close(id: &str, secs: u64, crashed: bool, reason: Option<String>) {
  {
    // The profile stays "running" (closing) until its data is sealed: quitting
    // waits on that.
    let mut runs = RUNS.lock();
    match runs.get_mut(id) {
      Some(r) if !r.finishing => {
        r.finishing = true;
        r.state = "closing".into();
      }
      _ => return, // already handled (a kill and the close event both arrive)
    }
  }
  emit_changed(&[id.to_string()], &[]);
  let _ = update(id, |p| p.run_seconds += secs);
  log_history(id, if crashed { "crashed" } else { "closed" }, json!({ "runSeconds": secs, "reason": reason }));
  let profile = get(id).ok();
  if let Some(p) = &profile {
    let kinds = p.clear_on_close.kinds();
    if !kinds.is_empty() && !p.ephemeral {
      let params = json!({ "engine": p.engine, "dir": data_dir(id), "downloadsDir": downloads_dir(id), "kinds": kinds });
      match engine::get().call("profileData.clear", params, Duration::from_secs(300)).await {
        Ok(_) => log_history(id, "data_cleared", json!({ "kinds": kinds, "onClose": true })),
        Err(e) => tracing::warn!(profile = id, "clearing on close failed: {e}"),
      }
    }
  }
  if let Err(e) = reseal(id).await {
    tracing::error!(profile = id, "could not encrypt the data again: {e:#}");
    log_history(id, "seal_failed", json!({ "error": format!("{e:#}") }));
  }
  RUNS.lock().remove(id);
  set_running(id, false);
  crate::sync::after_close(id);
  if crashed {
    notify_window(id, "crashed", reason.as_deref());
  }
}

/// Encrypt the data folder again if the profile keeps it encrypted.
async fn reseal(id: &str) -> Result<()> {
  let Ok(p) = get(id) else { return Ok(()) };
  let wants = p.lock.as_ref().is_some_and(|l| l.encrypt_data);
  if !wants || !data_dir(id).exists() {
    return Ok(());
  }
  let Some(key) = key_of(id) else {
    // Locked again while it ran (lock_now skips running profiles, so this
    // means the app is going away): the next unlock seals it.
    return Ok(());
  };
  let i = id.to_string();
  tokio::task::spawn_blocking(move || seal_data(&i, &key)).await??;
  Ok(())
}

/// After an unlock: a data folder left open (the app or the browser died
/// before it was sealed) is encrypted again before anything else uses it.
pub async fn reseal_leftover(id: &str) {
  if run_info(id).is_some() || !profile_dir(id).join("data").exists() {
    return;
  }
  let Ok(_busy) = busy_guard(&[id.to_string()]) else { return };
  if let Err(e) = reseal(id).await {
    tracing::warn!(profile = id, "could not encrypt leftover data: {e:#}");
  }
}

fn notify_window(id: &str, kind: &str, reason: Option<&str>) {
  if let Some(app) = app() {
    use tauri::Emitter;
    let name = get(id).map(|p| p.name).unwrap_or_default();
    let _ = app.emit(NOTICE_EVENT, json!({ "kind": kind, "id": id, "name": name, "reason": reason }));
  }
}

fn update(id: &str, f: impl FnOnce(&mut Profile)) -> Result<()> {
  {
    let mut store = STORE.write();
    let p = store.profiles.get_mut(id).ok_or_else(|| coded("not_found", "no such profile"))?;
    f(p);
    write_profile(p)?;
  }
  emit_changed(&[id.to_string()], &[]);
  Ok(())
}

/* ------------------------------------------------------------ checks */

/// Orders two build ids of an engine ("159.0-beta.48", "158.0.8127.36-1"),
/// as the engine does: the dotted version first, then the build, where a
/// leading word ranks below a number ("alpha.2" < "beta.1" < "1").
fn compare_builds(a: &str, b: &str) -> std::cmp::Ordering {
  fn parts(id: &str) -> (Vec<i64>, Vec<i64>) {
    let (version, build) = id.split_once('-').unwrap_or((id, ""));
    let version = version.split('.').map(|x| x.parse().unwrap_or(0)).collect();
    let build = build
      .split('.')
      .filter(|x| !x.is_empty())
      .map(|x| x.parse().unwrap_or_else(|_| x.chars().next().map_or(0, |c| c as i64 - 1024)))
      .collect();
    (version, build)
  }
  fn padded(a: &[i64], b: &[i64]) -> std::cmp::Ordering {
    (0..a.len().max(b.len())).map(|i| a.get(i).unwrap_or(&0).cmp(b.get(i).unwrap_or(&0))).find(|o| o.is_ne()).unwrap_or(std::cmp::Ordering::Equal)
  }
  let (va, ba) = parts(a);
  let (vb, bb) = parts(b);
  padded(&va, &vb).then_with(|| padded(&ba, &bb))
}

/// The Camoucat build that last ran a profile, from Firefox's own record
/// (compatibility.ini, "LastVersion=159.0-beta.48_20261214084233/…"). It
/// also knows runs on other devices (sync) that the history does not.
fn last_firefox_build(dir: &std::path::Path) -> Option<String> {
  let text = std::fs::read_to_string(dir.join("compatibility.ini")).ok()?;
  let value = text.lines().find_map(|l| l.trim().strip_prefix("LastVersion="))?;
  let version = value.split(['_', '/']).next()?.trim();
  (!version.is_empty()).then(|| version.to_string())
}

/// The build a profile opens with: its own, else the engine's default, else
/// the newest stable one installed.
async fn pick_build(p: &Profile) -> Result<Value> {
  pick_build_for(&p.engine, p.browser_version.as_deref()).await
}

/// A summary the engine read from launch options (what sites get), keeping
/// when the fingerprint was drawn from the stored one: the engine stamps it
/// with the time it read it.
pub(super) fn presented_summary(stored: Option<&Value>, presented: &Value) -> Value {
  let mut next = presented.clone();
  if let Some(at) = stored.and_then(|f| f.get("generatedAt")).filter(|v| v.is_string()) {
    next["generatedAt"] = at.clone();
  }
  next
}

/// `pick_build` for an engine and a pinned version: the build a fingerprint
/// is resolved for (fingerprint.generate) is the one the profile opens with.
pub(super) async fn pick_build_for(engine_id: &str, pinned: Option<&str>) -> Result<Value> {
  let list = engine::get()
    .call("browsers.installed", json!({ "engine": engine_id }), Duration::from_secs(60))
    .await
    .map_err(|e| anyhow!(e))?;
  let builds: Vec<Value> = list.as_array().cloned().unwrap_or_default().into_iter().filter(|b| b["healthy"] == json!(true)).collect();
  let by_id = |want: &str| builds.iter().find(|b| b["id"].as_str() == Some(want)).cloned();
  if let Some(v) = pinned {
    if let Some(b) = by_id(v) {
      return Ok(b);
    }
  }
  let default = settings::get().default_browser_versions.get(engine_id).cloned();
  if let Some(b) = default.as_deref().and_then(by_id) {
    return Ok(b);
  }
  builds
    .iter()
    .find(|b| b["prerelease"] != json!(true))
    .or_else(|| builds.first())
    .cloned()
    .ok_or_else(|| coded("no_build", format!("no {engine_id} build is installed; install one on the Browsers page")))
}

/// A quick TCP connect to the proxy: catches a dead or mistyped proxy in a
/// few seconds instead of a browser that never loads a page.
async fn check_proxy(host: &str, port: u16) -> Result<()> {
  let target = format!("{host}:{port}");
  let addrs: Vec<_> = tokio::task::spawn_blocking({
    let t = target.clone();
    move || t.to_socket_addrs().map(|a| a.collect::<Vec<_>>())
  })
  .await?
  .map_err(|_| coded("proxy_dns", &target))?;
  let mut last = String::from("no address");
  for addr in addrs.into_iter().take(3) {
    match tokio::time::timeout(Duration::from_secs(6), tokio::net::TcpStream::connect(addr)).await {
      Ok(Ok(_)) => return Ok(()),
      Ok(Err(e)) => last = e.to_string(),
      Err(_) => last = "timed out".into(),
    }
  }
  tracing::info!(%target, "proxy check failed: {last}");
  Err(coded("proxy_down", target))
}

/// Free space on the disk holding the profiles, in bytes.
fn free_space() -> Option<u64> {
  let dir = paths::get().profiles_dir.clone();
  let disks = sysinfo::Disks::new_with_refreshed_list();
  disks
    .list()
    .iter()
    .filter(|d| dir.starts_with(d.mount_point()))
    .max_by_key(|d| d.mount_point().as_os_str().len())
    .map(|d| d.available_space())
}

const MIN_FREE: u64 = 300 * 1024 * 1024;

/// The proxy for the engine: {kind, host, port, username, password}, or a
/// tunnel {kind, config}, and its rotation. A library proxy that was deleted is an error, never "no proxy".
fn proxy_params(p: &Profile) -> Result<Option<(Value, Option<Value>)>> {
  super::proxies::resolve(&p.proxy)
}

/* ------------------------------------------------------------ launch guard */

// With Settings' launch guard on (`requireProxy`), a profile that would
// browse from this machine's own IP does not open, whoever opens it: the
// window, a bulk open, a link, the API, MCP and the assistant, recipes,
// schedules and the cookie robot all come through launch_opts. A profile or
// a group marked "allow direct connection" is meant to run without a proxy
// and opens as before.
//
// A proxy that is set but down is not the guard's business: the TCP check
// below (check_proxy) and the engine's tunnel start already refuse it, and a
// launch never falls back to a direct connection. Real-identity mode
// (passthrough) is about the fingerprint, not the IP, so it gets no pass.

/// Where a launch's traffic would leave from, as the guard sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Egress {
  /// Through a proxy or a tunnel (a rotation pool only ever holds proxies).
  Proxy,
  /// No proxy or VPN: this machine's own address.
  Direct,
  /// A proxy is set, but its bypass list sends every site around it.
  BypassAll,
}

/// A bypass entry that matches every host ("*", "*.*", or one of those
/// limited to a port, like "*:443"): Chromium then sends that traffic
/// straight out.
fn bypasses_everything(list: &[String]) -> bool {
  list.iter().any(|raw| {
    let entry = raw.trim();
    let host = match entry.rsplit_once(':') {
      Some((h, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => h,
      _ => entry,
    };
    host.contains('*') && host.chars().all(|c| c == '*' || c == '.')
  })
}

fn egress_of(p: &Profile) -> Egress {
  match proxy_params(p) {
    Ok(None) => Egress::Direct,
    Ok(Some(_)) if bypasses_everything(&p.proxy.bypass) => Egress::BypassAll,
    Ok(Some(_)) => Egress::Proxy,
    // Set but unusable (deleted from the library, an unknown type): not a
    // direct connection. The launch fails a moment later with that error,
    // which says what to fix.
    Err(_) => Egress::Proxy,
  }
}

/// The guard's decision. `allowed`: the profile or its group may run direct.
fn guard_verdict(required: bool, egress: Egress, allowed: bool, name: &str) -> Result<()> {
  if !required || allowed {
    return Ok(());
  }
  let why = match egress {
    Egress::Proxy => return Ok(()),
    Egress::Direct => format!("“{name}” has no proxy or VPN"),
    Egress::BypassAll => format!("the proxy bypass list of “{name}” sends every site around the proxy"),
  };
  Err(coded(
    "no_proxy",
    format!(
      "{why}, so it would browse from this computer's real IP, and the launch guard (Settings › Launch protection) blocks that. \
       Set a proxy on the profile's Proxy tab, or turn on “Allow direct connection” for the profile or its group if it is meant to run without one"
    ),
  ))
}

/// Refuses the launch when the guard is on and the profile would go out
/// directly (see above). Cheap: settings, the library and the proxy list.
pub(crate) fn launch_guard(p: &Profile) -> Result<()> {
  let required = settings::get().require_proxy;
  if !required {
    return Ok(());
  }
  let group_allows = p
    .group_id
    .as_deref()
    .is_some_and(|g| STORE.read().library.groups.iter().any(|x| x.id == g && x.allow_direct));
  guard_verdict(required, egress_of(p), p.allow_direct || group_allows, &p.name)
}

/// Does the profile's fingerprint agree with its engine, system, language,
/// time zone and IP? `lookup` finds the exit IP (network, a few seconds).
pub async fn check(id: &str, lookup: bool) -> Result<Value> {
  check_id(id)?;
  let p = get(id)?;
  if lookup {
    require_unlocked(&p)?;
  }
  let manual = |v: &AutoValue| (v.mode == "manual" && !v.value.trim().is_empty()).then(|| v.value.trim().to_string());
  let proxy = if lookup { proxy_params(&p)?.map(|(u, _)| u) } else { None };
  if let Some(u) = &proxy {
    super::proxies::ensure_tools([u]).await?;
  }
  let params = json!({
    "engine": p.engine,
    "dir": profile_dir(id),
    "os": p.os,
    "locale": manual(&p.locale),
    "timezone": manual(&p.timezone),
    "proxy": proxy,
    "lookup": lookup,
  });
  let mut report = engine::get().call("fingerprint.check", params, Duration::from_secs(60)).await.map_err(|e| anyhow!(e))?;
  // Extensions that can send traffic past the proxy (73), when there is one to bypass.
  if p.proxy.kind != "none" {
    if let Some(list) = report.get_mut("issues").and_then(Value::as_array_mut) {
      list.extend(super::extensions::issues(&p));
    }
  }
  Ok(report)
}

fn screen_bounds(o: &Value) -> Option<Value> {
  o.get("window").filter(|w| w.is_object()).cloned()
}

/* ------------------------------------------------------------ API */

pub async fn launch(id: &str) -> Result<Value> {
  launch_with(id, false).await
}

/// How a profile opens besides its own settings.
#[derive(Debug, Clone, Copy, Default)]
pub struct LaunchOpts {
  /// Without a window (the cookie robot, scripts).
  pub headless: bool,
  /// Camouwolf: a DevTools port for Puppeteer, also when the profile does not ask for one.
  pub remote_debugging: bool,
}

/// Opens a profile; `headless` runs it without a window (the cookie robot).
pub async fn launch_with(id: &str, headless: bool) -> Result<Value> {
  launch_opts(id, LaunchOpts { headless, ..Default::default() }).await
}

pub async fn launch_opts(id: &str, opts: LaunchOpts) -> Result<Value> {
  check_id(id)?;
  if SHUTTING_DOWN.load(Ordering::SeqCst) {
    return Err(coded("busy", "the app is closing"));
  }
  // Synced data still coming in (another device just closed it) or going up:
  // wait for it rather than refusing the profile as busy.
  drop(crate::sync::data_guard(id).lock_owned().await);
  let p = get(id)?;
  if p.deleted_at.is_some() {
    return Err(coded("bad_request", "restore the profile from the trash first"));
  }
  require_unlocked(&p)?;
  if opts.remote_debugging && p.engine != "camouwolf" {
    return Err(coded("bad_request", "only Camouwolf profiles open a DevTools port; connect to Camoucat with Playwright"));
  }
  // Decided before the claim (no other lock under RUNS), told after the
  // "already open" check: a script asking to start an open profile still
  // finds it open.
  let guard = launch_guard(&p);
  {
    // Claim the profile before anything slow, so a double click opens it once.
    let mut runs = RUNS.lock();
    if runs.contains_key(id) {
      return Err(coded("running", format!("“{}” is already open", p.name)));
    }
    if BUSY.lock().contains(id) {
      return Err(coded("busy", format!("“{}” is busy with another task", p.name)));
    }
    if let Err(e) = guard {
      drop(runs);
      tracing::info!(profile = id, "launch refused by the launch guard: no proxy");
      log_history(id, "launch_failed", json!({ "error": format!("{e:#}") }));
      return Err(e);
    }
    runs.insert(id.to_string(), RunInfo { state: "starting".into(), started_at: Utc::now().timestamp_millis(), finishing: false });
  }
  set_running(id, true);
  // Synced: take the lock and the newest browser data first.
  if let Err(e) = crate::sync::before_launch(id).await {
    RUNS.lock().remove(id);
    set_running(id, false);
    return Err(e);
  }
  match open(&p, opts).await {
    Ok(v) => Ok(v),
    Err(e) => {
      RUNS.lock().remove(id);
      let _ = reseal(id).await;
      set_running(id, false);
      crate::sync::launch_failed(id);
      log_history(id, "launch_failed", json!({ "error": format!("{e:#}") }));
      Err(e)
    }
  }
}

async fn open(p: &Profile, opts: LaunchOpts) -> Result<Value> {
  let headless = opts.headless;
  let id = p.id.as_str();
  let o = &p.fingerprint_options;
  let passthrough = o.get("passthrough").and_then(Value::as_bool).unwrap_or(false);

  // Checks first: nothing is decrypted for a launch that cannot happen.
  let build = pick_build(p).await?;
  let fp_file = profile_dir(id).join("fingerprint.json");
  if !passthrough && !fp_file.is_file() {
    return Err(coded("fingerprint", "the profile has no fingerprint; draw a new one in its settings"));
  }
  if let Some(free) = free_space() {
    if free < MIN_FREE {
      return Err(coded("disk_full", format!("only {} MB free on the profiles disk", free / 1024 / 1024)));
    }
  }
  if !passthrough {
    let report = check(id, false).await?;
    let errors: Vec<String> = report["issues"]
      .as_array()
      .into_iter()
      .flatten()
      .filter(|i| i["level"] == "error")
      .filter_map(|i| i["code"].as_str().map(str::to_string))
      .collect();
    if !errors.is_empty() {
      return Err(coded("fingerprint", format!("the fingerprint does not fit this profile ({})", errors.join(", "))));
    }
  }
  let (proxy, rotation) = match proxy_params(p)? {
    Some((u, r)) => {
      // A tunnel's server may answer only over UDP (WireGuard): the engine
      // finds out when it starts the tunnel, with the tunnel's own error.
      if let Some(host) = u["host"].as_str() {
        check_proxy(host, u["port"].as_u64().unwrap_or(0) as u16).await?;
      }
      let pool = r.as_ref().and_then(|r| r["pool"].as_array().cloned()).unwrap_or_default();
      super::proxies::ensure_tools(std::iter::once(&u).chain(pool.iter())).await?;
      (Some(u), r)
    }
    None => (None, None),
  };
  let wants_geoip = !passthrough && (p.timezone.mode == "auto" || p.locale.mode == "auto" || p.geolocation.mode == "auto");
  let geoip = if wants_geoip {
    engine::get()
      .call("geoip.status", json!({}), Duration::from_secs(30))
      .await
      .ok()
      .and_then(|s| s.get("installed").and_then(Value::as_bool))
      .unwrap_or(false)
  } else {
    false
  };

  if profile_dir(id).join("data.sealed").is_file() {
    let key = key_of(id).ok_or_else(|| coded("locked", "unlock the profile first"))?;
    let i = id.to_string();
    let _busy = busy_guard(&[i.clone()])?;
    tokio::task::spawn_blocking(move || unseal_data(&i, &key)).await??;
  }

  let manual = |v: &AutoValue| (v.mode == "manual" && !v.value.trim().is_empty()).then(|| v.value.trim().to_string());
  let geolocation = match p.geolocation.mode.as_str() {
    "manual" => json!({ "latitude": p.geolocation.latitude, "longitude": p.geolocation.longitude, "accuracy": p.geolocation.accuracy }),
    "block" => json!("block"),
    _ => Value::Null,
  };
  let bookmarks = p
    .group_id
    .as_deref()
    .and_then(|g| {
      STORE.read().library.groups.iter().find(|x| x.id == g).map(|x| json!({ "name": x.name, "marks": x.bookmarks }))
    })
    // No group: the engine takes a folder left from an earlier group away.
    .unwrap_or(Value::Null);
  let flag = |k: &str| o.get(k).and_then(Value::as_bool).unwrap_or(false);
  // Camoucat only: Camouwolf draws the fonts it ships whatever the list says.
  let fonts = match o.get("fonts").filter(|v| v.is_array() && p.engine == "camoucat") {
    Some(list) => json!({ "list": list, "only": flag("customFontsOnly") }),
    None => Value::Null,
  };
  // Camoucat only: Chromium has no display profile option.
  let display_profile = o
    .get("displayProfile")
    .filter(|_| p.engine == "camoucat")
    .and_then(|v| super::model::display_profile_of(v).map(|_| v["data"].clone()))
    .unwrap_or(Value::Null);
  let mut params = json!({
    "id": id,
    "engine": p.engine,
    "executable": build["executable"],
    "userDataDir": data_dir(id),
    "fingerprintFile": fp_file,
    "downloadsDir": downloads_dir(id),
    "screenshotFile": profile_dir(id).join("screenshot.jpg"),
    "ephemeral": p.ephemeral,
    "extensions": super::extensions::launch_dirs(p),
    "os": if p.os == "auto" { Value::Null } else { json!(p.os) },
    "proxy": proxy,
    "certificates": p.proxy.certificates,
    "bypass": p.proxy.bypass,
    "rotation": rotation,
    "geoip": geoip,
    "locale": manual(&p.locale),
    "timezone": manual(&p.timezone),
    "geolocation": geolocation,
    "startUrls": p.start_urls,
    "blockWebrtc": flag("blockWebrtc"),
    "blockImages": flag("blockImages"),
    "blockWebgl": flag("blockWebgl"),
    "canvasNoise": o.get("canvasNoise").cloned().unwrap_or(Value::Null),
    "passthrough": passthrough,
    "askDownload": flag("askDownload"),
    "adblock": o.get("adblock").and_then(Value::as_bool).unwrap_or(true),
    "doh": o.get("doh").and_then(Value::as_str).unwrap_or(""),
    "humanize": flag("humanize"),
    "remoteDebugging": p.engine == "camouwolf" && (opts.remote_debugging || flag("remoteDebugging")),
    "addonTabs": o.get("addonTabs").and_then(Value::as_bool).unwrap_or(true),
    "disableCoop": flag("disableCoop"),
    "showCursor": p.engine == "camouwolf" && flag("showCursor"),
    "extraArgs": o.get("extraArgs").filter(|v| v.is_array()).cloned().unwrap_or(Value::Null),
    "extraPrefs": o.get("extraPrefs").filter(|v| v.is_object()).cloned().unwrap_or(Value::Null),
    "headless": headless,
    "virtualDisplay": headless && p.engine == "camouwolf" && cfg!(target_os = "linux") && settings::get().hidden_virtual_display,
    "bookmarks": bookmarks,
    "windowBounds": screen_bounds(o),
    "importFile": data_dir(id).join(super::IMPORT_FILE),
    // Values set by hand in the fingerprint form, as camoucore config keys.
    "config": o.get("overrides").filter(|v| v.is_object()).cloned().unwrap_or(Value::Null),
  });
  // Set apart: the json! above is at the macro's recursion limit.
  params["fonts"] = fonts;
  params["displayProfile"] = display_profile;
  // Firefox refuses a profile a newer build wrote last; the engine lets the
  // older build through, and the user hears about the step back (once: the
  // launch makes this build the last one).
  let downgrade = if p.engine == "camoucat" && !p.ephemeral {
    let to = build["id"].as_str().unwrap_or_default();
    last_firefox_build(&data_dir(id)).filter(|from| !to.is_empty() && compare_builds(from, to) == std::cmp::Ordering::Greater)
  } else {
    None
  };
  let result = match engine::get().call_coded("profile.launch", params, Duration::from_secs(180)).await {
    Ok(v) => v,
    Err((code, message)) => {
      if code == "timeout" {
        // The engine may still be starting it: stop that browser before its
        // folder is sealed again and the profile counts as closed.
        if engine::get().call("profile.kill", json!({ "id": id }), Duration::from_secs(30)).await.is_ok() {
          tokio::time::sleep(Duration::from_secs(2)).await;
        }
      }
      return Err(launch_error((code, message)));
    }
  };

  let now = Utc::now();
  update(id, |p| {
    p.open_count += 1;
    p.last_opened_at = Some(now);
    // What this launch presented, read from the options the browser started
    // with: after a browser update (the version) or on a smaller display
    // (the screen) the app shows what sites get. When it was drawn stays.
    if let Some(presented) = result.get("fingerprint").filter(|v| v.is_object()) {
      p.fingerprint = Some(presented_summary(p.fingerprint.as_ref(), presented));
    }
  })?;
  log_history(id, "opened", json!({ "build": build["id"], "geoip": geoip, "proxy": proxy.is_some(), "headless": headless }));
  if let Some(imp) = result.get("imported").filter(|v| {
    v.get("cookies").and_then(Value::as_u64).unwrap_or(0) + v.get("bookmarks").and_then(Value::as_u64).unwrap_or(0) > 0
  }) {
    log_history(id, "imported", imp.clone());
  }
  if wants_geoip && !geoip {
    notify_window(id, "geoip_missing", None);
  }
  if let Some(from) = &downgrade {
    log_history(id, "downgraded", json!({ "from": from, "to": build["id"] }));
    notify_window(id, "downgrade", Some(from));
  }
  set_state(id, "running", result.get("startedAt").and_then(Value::as_i64));
  Ok(view(&get(id)?))
}

/// Engine errors keep the codes the window knows; anything else is "launch".
fn launch_error((code, message): (String, String)) -> anyhow::Error {
  const KNOWN: &[&str] = &["running", "no_build", "damaged", "fingerprint", "proxy", "proxy_auth", "bad_request", "timeout", "engine_stopped"];
  coded(if KNOWN.contains(&code.as_str()) { &code } else { "launch" }, message)
}

pub async fn close(id: &str) -> Result<()> {
  check_id(id)?;
  if run_info(id).is_none() {
    return Ok(());
  }
  match engine::get().call_coded("profile.close", json!({ "id": id }), Duration::from_secs(45)).await {
    Ok(_) => Ok(()),
    // The engine no longer knows it (it restarted): finish here.
    Err((code, _)) if code == "not_running" || code == "engine_stopped" => {
      after_close(id, 0, false, Some("already gone".into())).await;
      Ok(())
    }
    Err((_, e)) => Err(anyhow!(e)),
  }
}

/// Closes the profile and waits until the app is done with it. `close`
/// returns once the browser is gone, but clearing on close and sealing the
/// data run after that, from the close event, and the profile stays open
/// ("closing") until they end. Whoever answers "closed" or uses the profile
/// next (the API, recipe runs, the agent's tools) waits here, so the next
/// call on the profile does not find it busy. False: still closing after `secs`.
pub async fn close_and_wait(id: &str, secs: u64) -> Result<bool> {
  close(id).await?;
  Ok(wait_closed(id, secs).await)
}

/// Waits up to `secs` until the profile is neither open nor closing.
pub async fn wait_closed(id: &str, secs: u64) -> bool {
  let end = std::time::Instant::now() + Duration::from_secs(secs);
  while run_info(id).is_some() {
    if std::time::Instant::now() >= end {
      return false;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
  }
  true
}

pub async fn kill(id: &str) -> Result<()> {
  check_id(id)?;
  if run_info(id).is_none() {
    return Ok(());
  }
  match engine::get().call_coded("profile.kill", json!({ "id": id }), Duration::from_secs(30)).await {
    Ok(_) => {
      log_history(id, "killed", json!({}));
      Ok(())
    }
    Err((code, _)) if code == "not_running" || code == "engine_stopped" => {
      after_close(id, 0, true, Some("killed".into())).await;
      Ok(())
    }
    Err((_, e)) => Err(anyhow!(e)),
  }
}

/// Close every open browser and wait until each profile's data is encrypted
/// again (the app is quitting).
pub async fn shutdown() {
  SHUTTING_DOWN.store(true, Ordering::SeqCst);
  if running_count() == 0 {
    return;
  }
  let _ = engine::get().call("profile.closeAll", json!({}), Duration::from_secs(60)).await;
  // after_close runs from the close events; sealing a large profile takes a
  // while, so wait for it (up to 10 minutes).
  for i in 0..2400 {
    if running_count() == 0 {
      return;
    }
    if i % 40 == 39 {
      tracing::info!(left = running_count(), "waiting for profiles to close before quitting");
    }
    tokio::time::sleep(Duration::from_millis(250)).await;
  }
  tracing::warn!(left = running_count(), "quitting with profiles still closing");
}

pub fn is_shutting_down() -> bool {
  SHUTTING_DOWN.load(Ordering::SeqCst)
}

/// Where an outside script connects to a running profile (Playwright, and CDP when its port is open).
pub async fn automation(id: &str) -> Result<Value> {
  check_id(id)?;
  if !matches!(run_info(id).map(|r| r.state), Some(s) if s == "running" || s == "unresponsive") {
    return Err(coded("not_running", "the profile is not open"));
  }
  engine::get()
    .call_coded("profile.automation", json!({ "id": id }), Duration::from_secs(30))
    .await
    .map_err(|(code, message)| coded(if code == "error" { "automation" } else { &code }, message))
}

/// Engine calls the window makes on a running profile.
pub async fn control(id: &str, method: &str, mut params: Value) -> Result<Value> {
  check_id(id)?;
  if !matches!(method, "openUrl" | "tabs" | "tabAction" | "screenshot" | "setWindow" | "traffic" | "rotate") {
    return Err(coded("bad_request", format!("unknown action {method}")));
  }
  if run_info(id).is_none() {
    return Err(coded("not_running", "the profile is not open"));
  }
  if !params.is_object() {
    params = json!({});
  }
  params["id"] = json!(id);
  engine::get()
    .call_coded(&format!("profile.{method}"), params, Duration::from_secs(60))
    .await
    .map_err(|(code, message)| if code == "error" { anyhow!(message) } else { coded(&code, message) })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn presented_summary_keeps_when_it_was_drawn() {
    let stored = json!({ "userAgent": "Firefox/146.0", "cores": 32, "generatedAt": "2026-01-01T00:00:00Z" });
    let presented = json!({ "userAgent": "Firefox/159.0", "cores": 12, "generatedAt": "2026-12-22T00:00:00Z" });
    let next = presented_summary(Some(&stored), &presented);
    assert_eq!(next["userAgent"], "Firefox/159.0");
    assert_eq!(next["cores"], 12);
    assert_eq!(next["generatedAt"], "2026-01-01T00:00:00Z");
    // A profile with no summary yet takes the presented one whole.
    assert_eq!(presented_summary(None, &presented), presented);
  }

  fn with_proxy(kind: &str, user: &str, pass: &str) -> Profile {
    let mut p = Profile::default();
    p.proxy = ProxySettings { kind: kind.into(), host: "10.0.0.1".into(), port: 1080, username: user.into(), password: pass.into(), ..Default::default() };
    p
  }

  #[test]
  fn builds_in_order() {
    use std::cmp::Ordering::*;
    // Every stable Camouwolf build is "1": the version decides.
    assert_eq!(compare_builds("159.0.8200.10-1", "158.0.8127.36-1"), Greater);
    assert_eq!(compare_builds("158.0.8127.36-alpha.2", "158.0.8127.36-1"), Less);
    assert_eq!(compare_builds("158.0.8127.36-alpha.1", "158.0.8127.36-alpha.2"), Less);
    assert_eq!(compare_builds("159.0-beta.48", "158.0.1-beta.41"), Greater);
    assert_eq!(compare_builds("159.0-beta.48", "159.0-beta.50"), Less);
    assert_eq!(compare_builds("159.0-beta.48", "159.0-beta.48"), Equal);
    assert_eq!(compare_builds("158.0-beta.40", "158.0.1-beta.41"), Less);
  }

  #[test]
  fn a_damaged_build_keeps_its_code() {
    // The window words it (profiles.errors.damaged) and offers the Browsers page for Repair.
    let e = launch_error(("damaged".into(), "Camoucat 158.0.1-beta.41 is damaged (1 file missing: libxul.so)".into()));
    assert!(e.to_string().starts_with("[damaged] "), "{e}");
  }

  #[test]
  fn last_build_from_compatibility_ini() {
    let dir = std::env::temp_dir().join(format!("camou-compat-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    assert_eq!(last_firefox_build(&dir), None);
    std::fs::write(dir.join("compatibility.ini"), "[Compatibility]\nLastVersion=159.0-beta.48_20261214084233/20261214084233\nLastOSABI=Linux_x86_64-gcc3\n").unwrap();
    assert_eq!(last_firefox_build(&dir).as_deref(), Some("159.0-beta.48"));
    std::fs::write(dir.join("compatibility.ini"), "[Compatibility]\nLastOSABI=Linux_x86_64-gcc3\n").unwrap();
    assert_eq!(last_firefox_build(&dir), None);
    std::fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn launch_errors_keep_the_codes_the_window_words() {
    // A wrong proxy password has its own message in the window (profiles.errors.proxy_auth).
    let e = launch_error(("proxy_auth".into(), "the proxy refused the login (407)".into()));
    assert!(e.to_string().starts_with("[proxy_auth] "), "{e}");
    let e = launch_error(("weird".into(), "x".into()));
    assert!(e.to_string().starts_with("[launch] "), "{e}");
  }

  #[test]
  fn proxy_for_the_engine() {
    let (v, rot) = proxy_params(&with_proxy("socks5", "u", "p")).unwrap().unwrap();
    assert_eq!(v, json!({ "kind": "socks5", "host": "10.0.0.1", "port": 1080, "username": "u", "password": "p" }));
    assert!(rot.is_none());
    assert!(proxy_params(&with_proxy("none", "", "")).unwrap().is_none());
    assert!(proxy_params(&with_proxy("ftp", "", "")).is_err());
    // A library proxy that is gone never turns into "no proxy".
    let mut p = with_proxy("socks5", "u", "p");
    p.proxy.proxy_id = Some("gone".into());
    assert!(proxy_params(&p).is_err());
    // A tunnel goes as its link, never as a host to dial.
    let mut t = with_proxy("xray", "", "");
    t.proxy.config = "vless://id@h:443#x".into();
    assert_eq!(proxy_params(&t).unwrap().unwrap().0, json!({ "kind": "xray", "config": "vless://id@h:443#x" }));
  }

  #[test]
  fn launch_guard_decides_on_the_exit() {
    use Egress::*;
    // Off: everything opens, as before the guard.
    for e in [Proxy, Direct, BypassAll] {
      assert!(guard_verdict(false, e, false, "Shop").is_ok(), "{e:?}");
    }
    // On: a proxy or tunnel opens; a direct exit does not, unless allowed.
    assert!(guard_verdict(true, Proxy, false, "Shop").is_ok());
    for e in [Direct, BypassAll] {
      let err = guard_verdict(true, e, false, "Shop").unwrap_err().to_string();
      assert!(err.starts_with("[no_proxy] "), "{err}");
      assert!(err.contains("“Shop”") && err.contains("Allow direct connection"), "says which profile and how to fix it: {err}");
      assert!(guard_verdict(true, e, true, "Shop").is_ok(), "allowed by the profile or its group: {e:?}");
    }
    assert!(guard_verdict(true, BypassAll, false, "Shop").unwrap_err().to_string().contains("bypass list"));
  }

  #[test]
  fn launch_guard_reads_the_profiles_proxy() {
    // No proxy at all, or a type with no address yet: direct.
    assert_eq!(egress_of(&with_proxy("none", "", "")), Egress::Direct);
    let mut empty = with_proxy("http", "", "");
    empty.proxy.host.clear();
    assert_eq!(egress_of(&empty), Egress::Direct);
    // A proxy, a tunnel, a rotation: through it.
    assert_eq!(egress_of(&with_proxy("socks5", "u", "p")), Egress::Proxy);
    let mut t = with_proxy("wireguard", "", "");
    t.proxy.config = "[Interface]\nPrivateKey = x\n".into();
    assert_eq!(egress_of(&t), Egress::Proxy);
    let mut r = with_proxy("http", "", "");
    r.proxy.rotate_every_min = 5;
    r.proxy.rotate_group = Some("pool".into());
    assert_eq!(egress_of(&r), Egress::Proxy);
    // A rotation group with no proxy to start from opens direct: guarded.
    let mut r = with_proxy("none", "", "");
    r.proxy.rotate_group = Some("pool".into());
    assert_eq!(egress_of(&r), Egress::Direct);
    // A deleted library proxy is not "direct": its own error comes at launch.
    let mut gone = with_proxy("socks5", "u", "p");
    gone.proxy.proxy_id = Some("gone".into());
    assert_eq!(egress_of(&gone), Egress::Proxy);
    // A bypass list that matches every site sends everything around the proxy.
    let mut b = with_proxy("http", "", "");
    b.proxy.bypass = vec!["*.example.com".into(), "10.0.0.5".into(), "localhost:8080".into()];
    assert_eq!(egress_of(&b), Egress::Proxy);
    for all in ["*", "*.*", " * ", "*:443", "**"] {
      b.proxy.bypass = vec!["example.com".into(), all.into()];
      assert_eq!(egress_of(&b), Egress::BypassAll, "{all}");
    }
  }

  #[tokio::test]
  async fn closed_means_put_away() {
    let id = "wait-closed-test";
    assert!(wait_closed(id, 1).await, "a profile that is not open: at once");
    // Closing (after_close still sealing): the wait lasts until its run state is gone.
    RUNS.lock().insert(id.into(), RunInfo { state: "closing".into(), started_at: 0, finishing: true });
    let done = tokio::spawn(async move {
      tokio::time::sleep(Duration::from_millis(300)).await;
      RUNS.lock().remove(id);
    });
    let t0 = std::time::Instant::now();
    assert!(wait_closed(id, 5).await);
    assert!(t0.elapsed() >= Duration::from_millis(250), "returned while still closing");
    done.await.unwrap();
    RUNS.lock().insert(id.into(), RunInfo { state: "closing".into(), started_at: 0, finishing: true });
    assert!(!wait_closed(id, 0).await, "false when it is still closing at the end");
    RUNS.lock().remove(id);
  }
}
