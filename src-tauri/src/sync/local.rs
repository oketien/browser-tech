//! What this device has, as sync objects, and putting in what came from
//! another device.
//!
//! Kinds: settings, status, tag, group, template, proxy, extension, profile,
//! preview (the profile's last screenshot), data (its browser data), recipe,
//! table. Schedules and the cookie robot stay on the device that runs them,
//! or two devices would both run them.

use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::Result;
use serde::de::DeserializeOwned;
use serde_json::{json, Map, Value};

use super::files::{self, Found};
use super::merge;
use super::Config;
use crate::paths;
use crate::profiles::{self, zipdir};

/// Order objects are put in: what others refer to first.
pub const KINDS: &[&str] = &["settings", "status", "tag", "group", "template", "proxy", "extension", "profile", "preview", "data", "recipe", "table"];

/// Settings that follow the person; the rest belong to the computer.
const SETTINGS_KEYS: &[&str] = &[
  "language",
  "theme",
  "accentColor",
  "uiScale",
  "soundEnabled",
  "soundVolume",
  "shortcuts",
  "showTips",
  "dismissedTips",
  "askProfileForLinks",
  "defaultEngine",
  "checkBrowserUpdates",
  "autoUpdateBrowsers",
  "includePrerelease",
  "removeOldBrowsers",
  "trashRetentionDays",
  "launchParallel",
];

/// Set while remote changes go in, so they do not look like local edits.
pub static APPLYING: AtomicBool = AtomicBool::new(false);

pub struct Item {
  pub kind: &'static str,
  pub id: String,
  /// The profile group it belongs to (what team members may be limited to).
  pub folder: String,
  /// What the server stores; for kinds with files, without the file list.
  pub body: Value,
  /// Read only when uploading (a picture); `stamp` stands for it meanwhile.
  pub lazy: bool,
  pub stamp: Option<Value>,
  /// Files that go with it, as found on disk.
  pub files: Option<Vec<Found>>,
}

impl Item {
  pub fn key(&self) -> String {
    format!("{}/{}", self.kind, self.id)
  }

  pub fn hash(&self) -> String {
    let files: Vec<Value> = self.files.as_ref().map(|f| f.iter().map(|x| json!([x.rel, x.size, x.mtime])).collect()).unwrap_or_default();
    merge::hash(&json!({ "b": self.stamp.as_ref().unwrap_or(&self.body), "f": files }))
  }

  /// The body to send, for lazy kinds.
  pub fn load(&self) -> Result<Value> {
    match self.kind {
      "preview" => {
        let file = profiles::profile_dir(&self.id).join("screenshot.jpg");
        let bytes = std::fs::read(&file)?;
        Ok(json!({ "jpg": super::crypto::b64(&bytes), "mtime": self.stamp.as_ref().map_or(json!(0), |s| s["mtime"].clone()) }))
      }
      _ => Ok(self.body.clone()),
    }
  }
}

pub fn key_of(kind: &str, id: &str) -> String {
  format!("{kind}/{id}")
}

/// Tag names can be anything; their object id is a hash.
pub fn tag_id(name: &str) -> String {
  merge::hash(&json!(name.to_lowercase()))
}

/// Put `upserts` into `list` by id and drop `removes`. Entries that do not
/// read are skipped with a warning.
pub fn merge_list<T: DeserializeOwned>(list: &mut Vec<T>, id: impl Fn(&T) -> String, upserts: Vec<Value>, removes: &[String]) {
  for v in upserts {
    match serde_json::from_value::<T>(v) {
      Ok(e) => {
        let eid = id(&e);
        match list.iter().position(|x| id(x) == eid) {
          Some(i) => list[i] = e,
          None => list.push(e),
        }
      }
      Err(e) => tracing::warn!("skipped a synced entry that does not read: {e}"),
    }
  }
  list.retain(|x| !removes.contains(&id(x)));
}

fn mtime_ms(path: &std::path::Path) -> Option<(u64, i64)> {
  let m = std::fs::metadata(path).ok()?;
  let t = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64;
  Some((m.len(), t))
}

/* ------------------------------------------------------------ snapshot */

/// Everything this device would sync, except browser data (see `data_item`).
pub fn snapshot(cfg: &Config) -> Vec<Item> {
  let mut out = Vec::new();
  let item = |kind: &'static str, id: String, folder: String, body: Value| Item { kind, id, folder, body, lazy: false, stamp: None, files: None };
  if cfg.settings {
    let s = serde_json::to_value(crate::settings::get()).unwrap_or_default();
    let mut m = Map::new();
    for k in SETTINGS_KEYS {
      if let Some(v) = s.get(*k) {
        m.insert(k.to_string(), v.clone());
      }
    }
    out.push(item("settings", "app".into(), String::new(), Value::Object(m)));
  }
  if cfg.profiles {
    let lib = profiles::library();
    for s in &lib.statuses {
      out.push(item("status", s.id.clone(), String::new(), serde_json::to_value(s).unwrap_or_default()));
    }
    for t in &lib.tags {
      out.push(item("tag", tag_id(&t.name), String::new(), serde_json::to_value(t).unwrap_or_default()));
    }
    for g in &lib.groups {
      out.push(item("group", g.id.clone(), String::new(), serde_json::to_value(g).unwrap_or_default()));
    }
    for t in &lib.templates {
      out.push(item("template", t.id.clone(), String::new(), serde_json::to_value(t).unwrap_or_default()));
    }
    for (id, folder, body) in profiles::sync_list() {
      if cfg.skip_profiles.contains(&id) {
        continue;
      }
      if let Some((size, mtime)) = mtime_ms(&profiles::profile_dir(&id).join("screenshot.jpg")) {
        out.push(Item { kind: "preview", id: id.clone(), folder: folder.clone(), body: Value::Null, lazy: true, stamp: Some(json!({ "size": size, "mtime": mtime })), files: None });
      }
      out.push(item("profile", id, folder, body));
    }
  }
  if cfg.proxies {
    for v in profiles::proxies::sync_list() {
      let id = v["id"].as_str().unwrap_or("").to_string();
      out.push(item("proxy", id, String::new(), v));
    }
  }
  if cfg.extensions {
    for v in profiles::extensions::sync_list() {
      let id = v["id"].as_str().unwrap_or("").to_string();
      let dir = v["dir"].as_str().unwrap_or("").to_string();
      let root = paths::get().root.clone();
      let found = if files::safe_rel(&dir, &["extensions"]) { files::scan(&root, &[dir.as_str()], &|_| false).unwrap_or_default() } else { Vec::new() };
      out.push(Item { kind: "extension", id, folder: String::new(), body: v, lazy: false, stamp: None, files: Some(found) });
    }
  }
  if cfg.automation {
    for v in crate::automation::recipes::sync_list() {
      let id = v["id"].as_str().unwrap_or("").to_string();
      out.push(item("recipe", id, String::new(), v));
    }
    let root = paths::get().root.clone();
    for v in crate::automation::tables::sync_list() {
      let id = v["id"].as_str().unwrap_or("").to_string();
      let rows = format!("tables/{id}.jsonl");
      let found = files::scan(&root, &[rows.as_str()], &|_| false).unwrap_or_default();
      out.push(Item { kind: "table", id, folder: String::new(), body: v, lazy: false, stamp: None, files: Some(found) });
    }
  }
  out.retain(|i| !i.id.is_empty());
  out
}

pub const DATA_INCLUDE: &[&str] = &["data", "data.sealed"];

/// A profile's browser data as it is on disk now (walks the folder).
pub fn data_item(id: &str, folder: &str, engine: &str) -> Result<Item> {
  let root = profiles::profile_dir(id);
  let found = files::scan(&root, DATA_INCLUDE, &skip_data)?;
  // When the newest file changed: the newer side wins a conflict.
  let at = found.iter().map(|f| f.mtime).max().unwrap_or(0).max(1);
  Ok(Item {
    kind: "data",
    id: id.to_string(),
    folder: folder.to_string(),
    body: json!({ "engine": engine, "at": at }),
    lazy: false,
    stamp: None,
    files: Some(found),
  })
}

fn skip_data(rel: &std::path::Path) -> bool {
  zipdir::skip_volatile(rel)
    || rel.file_name().and_then(|n| n.to_str()).is_some_and(|n| n == "DevToolsActivePort" || n.ends_with(".tmp") || n == ".sync-tmp" || n.starts_with(".com.google.Chrome."))
}

/* ------------------------------------------------------------ apply */

/// Put changes from another device in. Returns ids that must wait (a
/// running profile cannot be deleted under the browser).
pub fn apply(kind: &str, upserts: Vec<(String, Value)>, removes: Vec<String>) -> Result<Vec<String>> {
  if upserts.is_empty() && removes.is_empty() {
    return Ok(Vec::new());
  }
  APPLYING.store(true, Ordering::SeqCst);
  let result = apply_inner(kind, upserts, removes);
  APPLYING.store(false, Ordering::SeqCst);
  result
}

fn apply_inner(kind: &str, upserts: Vec<(String, Value)>, removes: Vec<String>) -> Result<Vec<String>> {
  let values = |u: Vec<(String, Value)>| u.into_iter().map(|(_, v)| v).collect::<Vec<_>>();
  match kind {
    "settings" => {
      if let Some((_, v)) = upserts.into_iter().last() {
        let mut patch = Map::new();
        for k in SETTINGS_KEYS {
          if let Some(x) = v.get(*k) {
            patch.insert(k.to_string(), x.clone());
          }
        }
        crate::commands::apply_settings_patch(Value::Object(patch))?;
      }
    }
    "status" | "tag" | "group" | "template" => {
      let kind = kind.to_string();
      profiles::mutate_library(move |lib, profiles| {
        let mut touched = Vec::new();
        match kind.as_str() {
          "status" => merge_list(&mut lib.statuses, |s| s.id.clone(), values(upserts), &removes),
          "tag" => merge_list(&mut lib.tags, |t| tag_id(&t.name), values(upserts), &removes),
          "group" => {
            merge_list(&mut lib.groups, |g| g.id.clone(), values(upserts), &removes);
            for (id, p) in profiles.iter_mut() {
              if p.group_id.as_ref().is_some_and(|g| removes.contains(g)) {
                p.group_id = None;
                touched.push(id.clone());
              }
            }
          }
          _ => merge_list(&mut lib.templates, |t| t.id.clone(), values(upserts), &removes),
        }
        Ok(((), touched))
      })?;
    }
    "proxy" => profiles::proxies::sync_apply(values(upserts), &removes)?,
    "extension" => profiles::extensions::sync_apply(values(upserts), &removes)?,
    "profile" => return profiles::sync_apply(upserts, &removes),
    "preview" => {
      for (id, v) in upserts {
        let Some(jpg) = v["jpg"].as_str().and_then(|s| super::crypto::unb64(s).ok()) else { continue };
        let dir = profiles::profile_dir(&id);
        if !dir.join("profile.json").is_file() {
          continue;
        }
        let file = dir.join("screenshot.jpg");
        paths::write_atomic(&file, &jpg)?;
        if let Some(ms) = v["mtime"].as_i64() {
          if let Ok(f) = std::fs::File::options().write(true).open(&file) {
            let _ = f.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms.max(0) as u64));
          }
        }
      }
      for id in removes {
        let _ = std::fs::remove_file(profiles::profile_dir(&id).join("screenshot.jpg"));
      }
    }
    "recipe" => crate::automation::recipes::sync_apply(values(upserts), &removes)?,
    "table" => crate::automation::tables::sync_apply(values(upserts), &removes)?,
    _ => {}
  }
  Ok(Vec::new())
}
