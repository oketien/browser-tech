//! What this device last synced, per space: the cursor in the server's
//! change list, the version and hash of every object, the body each was
//! last synced as (the base of a three-way merge), conflicts to show.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::paths;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Rec {
  /// Server version this device has.
  pub v: i64,
  /// Hash of the local thing when it was last synced ("" when unknown).
  pub h: String,
  /// Deleted on the server.
  pub d: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
  pub id: String,
  pub at: DateTime<Utc>,
  pub kind: String,
  pub object_id: String,
  pub name: String,
  /// Fields both sides changed ("" entries mean the whole thing).
  pub fields: Vec<String>,
  /// local, remote or merged.
  pub kept: String,
  /// The version with the other side's content, to restore it.
  pub other_version: i64,
  /// Who made the other change.
  pub by: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SpaceState {
  pub seq: i64,
  pub objects: BTreeMap<String, Rec>,
  pub conflicts: Vec<Conflict>,
  /// Remote changes that wait for something here (a profile to close).
  pub waiting: BTreeSet<String>,
  /// When this device's own change of an object was made, until it is
  /// sent: "the later edit wins" compares it with the other side's. Kept on
  /// disk, so an edit made offline or before a restart keeps its time.
  pub edited: BTreeMap<String, DateTime<Utc>>,
  /// The account's own space (true) or a team's (false); None in state
  /// kept by older versions, until a pass reaches the server. Lets edits be
  /// noted without the server.
  pub personal: Option<bool>,
}

pub fn space_dir(space: &str) -> PathBuf {
  super::dir().join("spaces").join(space)
}

pub fn load(space: &str) -> SpaceState {
  std::fs::read(space_dir(space).join("state.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn save(space: &str, st: &SpaceState) -> anyhow::Result<()> {
  let dir = space_dir(space);
  std::fs::create_dir_all(&dir)?;
  paths::write_atomic(&dir.join("state.json"), &serde_json::to_vec(st)?)?;
  Ok(())
}

fn base_path(space: &str, key: &str) -> PathBuf {
  let (kind, id) = key.split_once('/').unwrap_or(("x", key));
  space_dir(space).join("base").join(kind).join(format!("{id}.json"))
}

pub fn read_base(space: &str, key: &str) -> Option<Value> {
  // Whole bodies, proxy passwords and all: sealed like the files they mirror.
  std::fs::read(base_path(space, key)).ok().and_then(|b| crate::vault::open_file(&b)).and_then(|b| serde_json::from_slice(&b).ok())
}

pub fn write_base(space: &str, key: &str, body: &Value) {
  let p = base_path(space, key);
  if let Some(d) = p.parent() {
    let _ = std::fs::create_dir_all(d);
  }
  if let Err(e) = paths::write_atomic(&p, &crate::vault::seal_file(body.to_string().as_bytes())) {
    tracing::warn!("could not keep the sync base of {key}: {e}");
  }
}

/// Bases written before the vault: sealed once, before sync starts (so no
/// pass writes one meanwhile). Returns how many.
pub fn seal_old_bases() -> usize {
  fn walk(dir: &std::path::Path, n: &mut usize) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
      let p = e.path();
      match e.file_type() {
        Ok(t) if t.is_dir() => walk(&p, n),
        Ok(t) if t.is_file() && p.extension().is_some_and(|x| x == "json") => {
          let Ok(bytes) = std::fs::read(&p) else { continue };
          let sealed = crate::vault::seal_file(&bytes);
          if sealed != bytes && !bytes.starts_with(b"CAMOUVLT") && paths::write_atomic(&p, &sealed).is_ok() {
            *n += 1;
          }
        }
        _ => {}
      }
    }
  }
  let mut n = 0;
  if !crate::vault::ready() {
    return 0;
  }
  let Ok(spaces) = std::fs::read_dir(super::dir().join("spaces")) else { return 0 };
  for space in spaces.flatten() {
    let base = space.path().join("base");
    if base.is_dir() {
      walk(&base, &mut n);
    }
  }
  n
}

pub fn remove_base(space: &str, key: &str) {
  let _ = std::fs::remove_file(base_path(space, key));
}

pub const MAX_CONFLICTS: usize = 200;

impl SpaceState {
  pub fn add_conflict(&mut self, c: Conflict) {
    self.conflicts.insert(0, c);
    self.conflicts.truncate(MAX_CONFLICTS);
  }
}
