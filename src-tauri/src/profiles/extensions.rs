//! The extension library (70 to 73): extensions fetched once from the Chrome
//! Web Store (Camouwolf) or addons.mozilla.org (Camoucat), or added from a
//! .crx, .xpi, .zip or folder, then given to profiles and groups. Kept in
//! extensions.json; the unpacked files live under extensions/<id>/ and the
//! browsers load them from there. Store extensions update themselves (72);
//! what an extension may do to take traffic past the profile's proxy is
//! read from its manifest and shown wherever it is chosen (73).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Emitter;

use super::{app, coded, fresh_id, is_running, mutate_library, BulkResult, Profile, STORE};
use crate::{engine, paths, settings};

pub const CHANGED_EVENT: &str = "extensions://changed";
/// First automatic update check after start, then every few hours.
const FIRST_CHECK: Duration = Duration::from_secs(120);
const CHECK_EVERY: Duration = Duration::from_secs(6 * 3600);

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExtensionEntry {
  pub id: String,
  /// camouwolf or camoucat: the browser it runs in.
  pub engine: String,
  /// cws, amo or file.
  pub source: String,
  /// The store's id (Chrome id or the add-on's guid); for a file, the id it got.
  pub store_id: String,
  pub slug: String,
  pub store_url: String,
  /// The file or folder it was added from.
  pub file_path: String,
  pub name: String,
  pub description: String,
  pub version: String,
  pub icon: Option<String>,
  pub manifest_version: u32,
  pub permissions: Vec<String>,
  pub host_permissions: Vec<String>,
  /// [{code, level, optional?}] from the engine's risksOf.
  pub risks: Vec<Value>,
  /// What keeps its identity (and so its data) across updates.
  pub key: Option<String>,
  pub chrome_id: Option<String>,
  pub gecko_id: Option<String>,
  /// The manifest suits its engine (MV3 for Chromium; scripts for Firefox).
  pub fits_engine: bool,
  /// Folder the browsers load, relative to the data root.
  pub dir: String,
  /// The folder before the last update: a profile still open may use it.
  pub previous_dir: Option<String>,
  pub enabled: bool,
  pub auto_update: bool,
  pub latest_version: Option<String>,
  pub checked_at: Option<DateTime<Utc>>,
  pub check_error: Option<String>,
  pub created_at: Option<DateTime<Utc>>,
  pub updated_at: Option<DateTime<Utc>>,
}

static EXTS: Lazy<RwLock<Vec<ExtensionEntry>>> = Lazy::new(|| RwLock::new(Vec::new()));
/// One fetch or update at a time per entry.
static WORKING: Lazy<parking_lot::Mutex<HashSet<String>>> = Lazy::new(Default::default);

fn file() -> PathBuf {
  paths::get().root.join("extensions.json")
}

fn root_dir() -> PathBuf {
  paths::get().root.join("extensions")
}

pub fn load() {
  let list: Vec<ExtensionEntry> = match std::fs::read(file()) {
    Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
      let backup = file().with_extension(format!("broken-{}.json", Utc::now().format("%Y%m%d-%H%M%S")));
      let _ = std::fs::copy(file(), &backup);
      tracing::warn!("extensions.json unreadable ({e}); kept a copy at {}", backup.display());
      Vec::new()
    }),
    Err(_) => Vec::new(),
  };
  // Nothing runs yet: folders no entry uses (old versions, a failed add) go.
  let keep: HashSet<PathBuf> = list.iter().map(|e| paths::get().root.join(&e.dir)).collect();
  let ids: HashSet<&str> = list.iter().map(|e| e.id.as_str()).collect();
  if let Ok(dirs) = std::fs::read_dir(root_dir()) {
    for d in dirs.flatten() {
      let name = d.file_name().to_string_lossy().to_string();
      if !ids.contains(name.as_str()) {
        let _ = std::fs::remove_dir_all(d.path());
        continue;
      }
      if let Ok(versions) = std::fs::read_dir(d.path()) {
        for v in versions.flatten() {
          if !keep.contains(&v.path()) {
            let _ = std::fs::remove_dir_all(v.path());
          }
        }
      }
    }
  }
  let mut list = list;
  for e in &mut list {
    e.previous_dir = None;
  }
  *EXTS.write() = list;
}

fn save(list: &[ExtensionEntry]) -> Result<()> {
  paths::write_atomic(&file(), &serde_json::to_vec_pretty(list)?)?;
  Ok(())
}

fn emit() {
  if let Some(app) = app() {
    let _ = app.emit(CHANGED_EVENT, json!({}));
  }
  crate::sync::changed();
}

fn mutate<T>(f: impl FnOnce(&mut Vec<ExtensionEntry>) -> Result<T>) -> Result<T> {
  let out = {
    let mut list = EXTS.write();
    let out = f(&mut list)?;
    save(&list)?;
    out
  };
  emit();
  Ok(out)
}

pub fn get(id: &str) -> Option<ExtensionEntry> {
  EXTS.read().iter().find(|e| e.id == id).cloned()
}

/// Every extension, with the profiles and groups that use it.
pub fn list() -> Vec<Value> {
  let store = STORE.read();
  let list = EXTS.read();
  list
    .iter()
    .map(|e| {
      let profiles = store.profiles.values().filter(|p| p.deleted_at.is_none() && p.extensions.contains(&e.id)).count();
      let groups: Vec<&str> = store.library.groups.iter().filter(|g| g.extensions.contains(&e.id)).map(|g| g.id.as_str()).collect();
      let mut v = serde_json::to_value(e).unwrap_or(Value::Null);
      v["profiles"] = json!(profiles);
      v["groups"] = json!(groups);
      v["updateAvailable"] = json!(e.latest_version.as_deref().is_some_and(|l| newer(l, &e.version)));
      v
    })
    .collect()
}

/// 1.2.10 > 1.2.9 (numbers compare as numbers, missing parts as 0).
fn newer(a: &str, b: &str) -> bool {
  let parts = |s: &str| s.split(['.', '-', '+']).map(str::to_string).collect::<Vec<_>>();
  let (pa, pb) = (parts(a), parts(b));
  for i in 0..pa.len().max(pb.len()) {
    let x = pa.get(i).map(String::as_str).unwrap_or("0");
    let y = pb.get(i).map(String::as_str).unwrap_or("0");
    let ord = match (x.parse::<u64>(), y.parse::<u64>()) {
      (Ok(a), Ok(b)) => a.cmp(&b),
      _ => x.cmp(y),
    };
    if ord != std::cmp::Ordering::Equal {
      return ord == std::cmp::Ordering::Greater;
    }
  }
  false
}

fn rel(abs: &str) -> String {
  let p = Path::new(abs);
  p.strip_prefix(&paths::get().root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_else(|_| abs.to_string())
}

/// Copy what the engine read from the package into the entry.
fn fill(e: &mut ExtensionEntry, v: &Value) {
  let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
  let strings = |k: &str| v.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
  e.engine = s("engine").unwrap_or_else(|| e.engine.clone());
  e.name = s("name").unwrap_or_default();
  e.description = s("description").unwrap_or_default().chars().take(500).collect();
  e.version = s("version").unwrap_or_default();
  e.icon = s("icon");
  e.manifest_version = v.get("manifestVersion").and_then(Value::as_u64).unwrap_or(2) as u32;
  e.permissions = strings("permissions");
  e.host_permissions = strings("hostPermissions");
  e.risks = v.get("risks").and_then(Value::as_array).cloned().unwrap_or_default();
  e.key = s("key").or(e.key.take());
  e.chrome_id = s("chromeId");
  e.gecko_id = s("geckoId");
  e.fits_engine = v.get("fitsEngine").and_then(Value::as_bool).unwrap_or(true);
  if let Some(id) = s("storeId") {
    e.store_id = id;
  }
  if let Some(slug) = s("slug") {
    e.slug = slug;
  }
  if let Some(u) = s("storeUrl").filter(|u| !u.is_empty()) {
    e.store_url = u;
  }
  if let Some(d) = s("dir") {
    e.dir = rel(&d);
  }
  e.updated_at = Some(Utc::now());
}

struct Working(String);
impl Drop for Working {
  fn drop(&mut self) {
    WORKING.lock().remove(&self.0);
  }
}
fn claim(id: &str) -> Result<Working> {
  if !WORKING.lock().insert(id.to_string()) {
    return Err(coded("busy", "this extension is being fetched already"));
  }
  Ok(Working(id.to_string()))
}

async fn prune(entry_id: &str, keep: Vec<PathBuf>) {
  let params = json!({ "entryId": entry_id, "keep": keep });
  if let Err(e) = engine::get().call("extensions.prune", params, Duration::from_secs(60)).await {
    tracing::warn!(extension = entry_id, "could not remove old extension files: {e}");
  }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AddInput {
  /// cws, amo or file.
  pub source: String,
  /// A store link or id (cws, amo).
  #[serde(rename = "ref")]
  pub reference: String,
  /// A .crx, .xpi, .zip or folder (file).
  pub path: String,
  /// For a file: the browser it is for (else guessed from the file).
  pub engine: Option<String>,
  /// For a file: put it in place of this entry, keeping its identity and data.
  pub replace: Option<String>,
}

/// Fetch an extension into the library (or a new version of an entry from a file).
pub async fn add(input: AddInput) -> Result<ExtensionEntry> {
  if !matches!(input.source.as_str(), "cws" | "amo" | "file") {
    return Err(coded("bad_request", "source must be cws, amo or file"));
  }
  let base = match input.replace.as_deref() {
    Some(id) => Some(get(id).ok_or_else(|| coded("not_found", "no such extension"))?),
    None => None,
  };
  if base.is_none() {
    // Known already: say so before downloading it again.
    let r = input.reference.trim();
    let twin = EXTS.read().iter().find(|e| match input.source.as_str() {
      "cws" => e.engine == "camouwolf" && e.store_id.len() == 32 && r.contains(&e.store_id),
      "amo" => e.engine == "camoucat" && (r == e.store_id || (!e.slug.is_empty() && (r == e.slug || r.contains(&format!("/addon/{}", e.slug))))),
      // The same file again would get a new identity: "replace with a new file" updates one.
      "file" => e.source == "file" && Path::new(&e.file_path) == Path::new(&input.path) && input.engine.as_deref().is_none_or(|x| x == e.engine),
      _ => false,
    }).map(|e| e.name.clone());
    if let Some(name) = twin {
      return Err(coded("exists", format!("“{name}” is in the library already")));
    }
  }
  let entry_id = base.as_ref().map(|b| b.id.clone()).unwrap_or_else(fresh_id);
  let _claim = claim(&entry_id)?;
  // A regional tag (pt-BR, zh-CN): the store and _locales know those, not "pt", "zh".
  let lang = crate::i18n::tag(&settings::get().language);
  let params = json!({
    "source": input.source,
    "ref": input.reference,
    "path": input.path,
    "engine": base.as_ref().map(|b| b.engine.clone()).or(input.engine.clone()),
    "entryId": entry_id,
    "key": base.as_ref().and_then(|b| b.key.clone()),
    "geckoId": base.as_ref().and_then(|b| b.gecko_id.clone()),
    "lang": lang,
  });
  let v = engine::get().call("extensions.add", params, Duration::from_secs(300)).await.map_err(|e| anyhow!(e))?;
  let new_dir = v.get("dir").and_then(Value::as_str).unwrap_or_default().to_string();

  if let Some(mut e) = base {
    let old = paths::get().root.join(&e.dir);
    fill(&mut e, &v);
    e.file_path = input.path.clone();
    e.previous_dir = Some(rel(&old.to_string_lossy()));
    e.latest_version = None;
    let saved = e.clone();
    mutate(|list| {
      if let Some(x) = list.iter_mut().find(|x| x.id == e.id) {
        *x = e;
      }
      Ok(())
    })?;
    prune(&saved.id, vec![PathBuf::from(&new_dir), old]).await;
    return Ok(saved);
  }

  let mut e = ExtensionEntry {
    id: entry_id.clone(),
    source: input.source.clone(),
    file_path: if input.source == "file" { input.path.clone() } else { String::new() },
    enabled: true,
    auto_update: input.source != "file",
    created_at: Some(Utc::now()),
    ..Default::default()
  };
  fill(&mut e, &v);
  // The same store extension twice would load twice: keep the one there is.
  let twin = EXTS.read().iter().find(|x| x.engine == e.engine && !x.store_id.is_empty() && x.store_id == e.store_id).cloned();
  if let Some(t) = twin {
    prune(&entry_id, Vec::new()).await;
    return Err(coded("exists", format!("“{}” is in the library already", t.name)));
  }
  let saved = e.clone();
  mutate(|list| {
    list.push(e);
    Ok(())
  })?;
  Ok(saved)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SetInput {
  pub ids: Vec<String>,
  pub enabled: Option<bool>,
  pub auto_update: Option<bool>,
  pub name: Option<String>,
}

pub fn set(input: SetInput) -> Result<()> {
  mutate(|list| {
    for e in list.iter_mut().filter(|e| input.ids.contains(&e.id)) {
      if let Some(v) = input.enabled {
        e.enabled = v;
      }
      if let Some(v) = input.auto_update {
        e.auto_update = v && e.source != "file";
      }
      if let Some(n) = input.name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        e.name = n.chars().take(100).collect();
      }
    }
    Ok(())
  })
}

/// Profiles open now that load any of `ids`.
fn running_users(ids: &[String]) -> Vec<String> {
  let store = STORE.read();
  store
    .profiles
    .values()
    .filter(|p| is_running(&p.id))
    .filter(|p| uses(p, &store.library.groups).iter().any(|x| ids.contains(x)))
    .map(|p| p.name.clone())
    .collect()
}

/// The ids a profile loads: its group's, then its own.
fn uses(p: &Profile, groups: &[super::library::Group]) -> Vec<String> {
  let mut out: Vec<String> = Vec::new();
  let from_group = p.group_id.as_deref().and_then(|g| groups.iter().find(|x| x.id == g)).map(|g| g.extensions.clone()).unwrap_or_default();
  for id in from_group.into_iter().chain(p.extensions.iter().cloned()) {
    if !out.contains(&id) {
      out.push(id);
    }
  }
  out
}

/// Delete from the library, from every profile and group, and from disk.
pub async fn delete(ids: Vec<String>) -> Result<usize> {
  let open = running_users(&ids);
  if !open.is_empty() {
    return Err(coded("running", format!("close the profiles that use it first: {}", open.join(", "))));
  }
  mutate_library(|lib, profiles| {
    for g in &mut lib.groups {
      g.extensions.retain(|x| !ids.contains(x));
    }
    let mut touched = Vec::new();
    for p in profiles.values_mut() {
      let before = p.extensions.len();
      p.extensions.retain(|x| !ids.contains(x));
      if p.extensions.len() != before {
        touched.push(p.id.clone());
      }
    }
    Ok(((), touched))
  })?;
  let removed = mutate(|list| {
    let before = list.len();
    list.retain(|e| !ids.contains(&e.id));
    Ok(before - list.len())
  })?;
  for id in &ids {
    prune(id, Vec::new()).await;
  }
  Ok(removed)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AssignInput {
  pub ids: Vec<String>,
  pub profile_ids: Vec<String>,
  pub group_ids: Vec<String>,
  /// add or remove.
  pub mode: String,
}

/// Give extensions to profiles and groups, or take them away. A profile only
/// takes the ones for its engine; a group takes them all (its profiles may
/// run either), and each profile loads the ones for its engine.
pub fn assign(input: AssignInput) -> Result<BulkResult> {
  let add = input.mode != "remove";
  let known: Vec<ExtensionEntry> = EXTS.read().iter().filter(|e| input.ids.contains(&e.id)).cloned().collect();
  let mut result = BulkResult::default();
  mutate_library(|lib, profiles| {
    for g in lib.groups.iter_mut().filter(|g| input.group_ids.contains(&g.id)) {
      for e in &known {
        if add && !g.extensions.contains(&e.id) {
          g.extensions.push(e.id.clone());
        } else if !add {
          g.extensions.retain(|x| x != &e.id);
        }
      }
    }
    let mut touched = Vec::new();
    for id in &input.profile_ids {
      let Some(p) = profiles.get_mut(id) else { continue };
      let before = p.extensions.clone();
      for e in &known {
        if add && e.engine == p.engine && !p.extensions.contains(&e.id) {
          p.extensions.push(e.id.clone());
        } else if !add {
          p.extensions.retain(|x| x != &e.id);
        }
      }
      if p.extensions != before {
        p.updated_at = Utc::now();
        touched.push(p.id.clone());
        result.updated.push(p.id.clone());
      } else if add && known.iter().all(|e| e.engine != p.engine) {
        result.skipped.push(p.id.clone());
      }
    }
    Ok(((), touched))
  })?;
  emit();
  Ok(result)
}

/// The folders a profile's browser loads now, and the entries behind them.
pub fn for_launch(p: &Profile) -> Vec<ExtensionEntry> {
  let groups = STORE.read().library.groups.clone();
  let list = EXTS.read();
  uses(p, &groups)
    .iter()
    .filter_map(|id| list.iter().find(|e| &e.id == id))
    .filter(|e| e.enabled && e.engine == p.engine && paths::get().root.join(&e.dir).join("manifest.json").is_file())
    .cloned()
    .collect()
}

pub fn launch_dirs(p: &Profile) -> Vec<PathBuf> {
  for_launch(p).iter().map(|e| paths::get().root.join(&e.dir)).collect()
}

/// Check-report issues for extensions that can take traffic off the proxy (73).
pub fn issues(p: &Profile) -> Vec<Value> {
  let mut out = Vec::new();
  for e in for_launch(p) {
    for r in &e.risks {
      let code = r.get("code").and_then(Value::as_str).unwrap_or_default();
      let level = r.get("level").and_then(Value::as_str).unwrap_or_default();
      let optional = r.get("optional").and_then(Value::as_bool).unwrap_or(false);
      // Asked for only when the user allows it inside the extension: shown in its details, not here.
      if !matches!(level, "high" | "medium") || (optional && level != "high") {
        continue;
      }
      out.push(json!({
        "level": "warn",
        "code": format!("extension_{code}"),
        "params": { "name": e.name },
      }));
    }
  }
  out
}

/// Ask the stores for the newest versions of these entries (all store ones by default).
pub async fn check_updates(ids: Option<Vec<String>>) -> Result<Vec<Value>> {
  let items: Vec<Value> = EXTS
    .read()
    .iter()
    .filter(|e| e.source != "file" && ids.as_ref().is_none_or(|ids| ids.contains(&e.id)))
    .map(|e| json!({ "entryId": e.id, "source": e.source, "storeId": e.store_id, "version": e.version }))
    .collect();
  if items.is_empty() {
    return Ok(Vec::new());
  }
  let got = engine::get().call("extensions.checkUpdates", json!({ "items": items }), Duration::from_secs(120)).await.map_err(|e| anyhow!(e))?;
  let got = got.as_array().cloned().unwrap_or_default();
  mutate(|list| {
    for r in &got {
      let Some(e) = r.get("entryId").and_then(Value::as_str).and_then(|id| list.iter_mut().find(|x| x.id == id)) else { continue };
      e.checked_at = Some(Utc::now());
      e.check_error = r.get("error").and_then(Value::as_str).map(str::to_string);
      if let Some(l) = r.get("latest").and_then(Value::as_str) {
        e.latest_version = Some(l.to_string());
      }
    }
    Ok(())
  })?;
  Ok(got)
}

/// Fetch the newest version of each entry that has one, keeping its identity.
pub async fn update(ids: Vec<String>) -> Result<Value> {
  check_updates(Some(ids.clone())).await?;
  let due: Vec<ExtensionEntry> =
    EXTS.read().iter().filter(|e| ids.contains(&e.id) && e.latest_version.as_deref().is_some_and(|l| newer(l, &e.version))).cloned().collect();
  let mut updated = Vec::new();
  let mut failed = Vec::new();
  for e in due {
    match update_one(&e).await {
      Ok(v) => updated.push(json!({ "id": e.id, "name": e.name, "from": e.version, "to": v.version, "newRisks": new_risks(&e, &v) })),
      Err(err) => {
        let msg = format!("{err:#}");
        tracing::warn!(extension = e.id, "update failed: {msg}");
        let _ = mutate(|list| {
          if let Some(x) = list.iter_mut().find(|x| x.id == e.id) {
            x.check_error = Some(msg.clone());
          }
          Ok(())
        });
        failed.push(json!({ "id": e.id, "name": e.name, "error": msg }));
      }
    }
  }
  Ok(json!({ "updated": updated, "failed": failed }))
}

/// Risk codes the new version has and the old one did not.
fn new_risks(old: &ExtensionEntry, new: &ExtensionEntry) -> Vec<String> {
  let codes = |e: &ExtensionEntry| e.risks.iter().filter_map(|r| r.get("code").and_then(Value::as_str).map(str::to_string)).collect::<HashSet<_>>();
  let before = codes(old);
  codes(new).into_iter().filter(|c| !before.contains(c)).collect()
}

async fn update_one(e: &ExtensionEntry) -> Result<ExtensionEntry> {
  let _claim = claim(&e.id)?;
  let reference = if e.source == "amo" && !e.slug.is_empty() { e.slug.clone() } else { e.store_id.clone() };
  let params = json!({
    "source": e.source,
    "ref": reference,
    "engine": e.engine,
    "entryId": e.id,
    "key": e.key,
    "geckoId": e.gecko_id,
    "lang": crate::i18n::tag(&settings::get().language),
  });
  let v = engine::get().call("extensions.add", params, Duration::from_secs(300)).await.map_err(|e| anyhow!(e))?;
  let old_dir = paths::get().root.join(&e.dir);
  let mut next = e.clone();
  fill(&mut next, &v);
  next.previous_dir = Some(e.dir.clone());
  next.latest_version = None;
  next.check_error = None;
  next.checked_at = Some(Utc::now());
  let new_dir = paths::get().root.join(&next.dir);
  let saved = next.clone();
  mutate(|list| {
    if let Some(x) = list.iter_mut().find(|x| x.id == next.id) {
      // Keep what the user changed meanwhile.
      next.enabled = x.enabled;
      next.auto_update = x.auto_update;
      *x = next;
    }
    Ok(())
  })?;
  // The version before stays for a profile still open with it.
  prune(&saved.id, vec![new_dir, old_dir]).await;
  Ok(saved)
}

/// Updates the store extensions that update themselves, now and every few hours.
pub fn init() {
  tauri::async_runtime::spawn(async {
    tokio::time::sleep(FIRST_CHECK).await;
    loop {
      if super::launcher::is_shutting_down() {
        break;
      }
      let ids: Vec<String> = EXTS.read().iter().filter(|e| e.auto_update && e.source != "file").map(|e| e.id.clone()).collect();
      if !ids.is_empty() {
        match update(ids).await {
          Ok(r) => {
            let n = r["updated"].as_array().map_or(0, Vec::len);
            if n > 0 {
              tracing::info!(count = n, "extensions updated");
              if let Some(app) = app() {
                let _ = app.emit("extensions://updated", &r);
              }
            }
          }
          Err(e) => tracing::warn!("extension update check failed: {e:#}"),
        }
      }
      tokio::time::sleep(CHECK_EVERY).await;
    }
  });
}

/// Search addons.mozilla.org.
pub async fn search(query: &str, page: u32) -> Result<Value> {
  let params = json!({ "query": query, "page": page, "lang": crate::i18n::tag(&settings::get().language) });
  engine::get().call("extensions.search", params, Duration::from_secs(60)).await.map_err(|e| anyhow!(e))
}

/* ------------------------------------------------------------ sync */

/// Every extension as stored, for sync (its files go by `dir`).
/// What each device keeps for itself: its own update checks and rollback.
const LOCAL_FIELDS: [&str; 4] = ["checkedAt", "checkError", "latestVersion", "previousDir"];

pub fn sync_list() -> Vec<Value> {
  EXTS
    .read()
    .iter()
    .filter_map(|e| serde_json::to_value(e).ok())
    .map(|mut v| {
      if let Some(o) = v.as_object_mut() {
        for f in LOCAL_FIELDS {
          o.remove(f);
        }
      }
      v
    })
    .collect()
}

/// Extensions from another device; their files are already in place.
pub fn sync_apply(mut upserts: Vec<Value>, removes: &[String]) -> Result<()> {
  {
    let mut list = EXTS.write();
    for u in upserts.iter_mut() {
      let id = u["id"].as_str().unwrap_or("");
      let Some(here) = list.iter().find(|e| e.id == id).and_then(|e| serde_json::to_value(e).ok()) else { continue };
      if here["version"] != u["version"] {
        // A new version came in: this device's check is out of date.
        continue;
      }
      for f in ["checkedAt", "checkError", "latestVersion"] {
        u[f] = here[f].clone();
      }
    }
    crate::sync::local::merge_list(&mut list, |e: &ExtensionEntry| e.id.clone(), upserts, removes);
    for e in list.iter_mut() {
      e.previous_dir = None;
    }
    save(&list)?;
  }
  for id in removes {
    let _ = std::fs::remove_dir_all(root_dir().join(id));
  }
  emit();
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn versions_compare_as_numbers() {
    assert!(newer("1.2.10", "1.2.9"));
    assert!(!newer("1.2.9", "1.2.10"));
    assert!(!newer("1.0", "1.0.0"));
    assert!(newer("13.61.0.0", "13.59.0.0"));
    assert!(newer("2.0.0", "1.99"));
  }

  #[test]
  fn a_profile_loads_its_group_extensions_then_its_own_once() {
    let g = super::super::library::Group { id: "g".into(), extensions: vec!["a".into(), "b".into()], ..Default::default() };
    let p = Profile { group_id: Some("g".into()), extensions: vec!["b".into(), "c".into()], ..Default::default() };
    assert_eq!(uses(&p, &[g]), vec!["a", "b", "c"]);
  }
}
