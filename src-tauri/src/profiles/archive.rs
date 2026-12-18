//! Profiles in and out of files: export some profiles to move them to
//! another machine, back up everything, restore a backup.
//!
//! A file is a zip with manifest.json and the profile folders as they sit on
//! disk (a locked profile stays encrypted inside). With a password, the zip
//! is encrypted as a whole (see secure::encrypt_file_with_password).

use std::collections::HashSet;
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::library::Library;
use super::{coded, emit_job, fresh_id, log_history, profile_dir, secure, zipdir, Profile};
use crate::{paths, settings};

const FORMAT: &str = "camou-manager";
const VERSION: u32 = 1;
pub const EXTENSION: &str = "camou";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestProfile {
  pub id: String,
  pub name: String,
  pub engine: String,
  #[serde(default)]
  pub locked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
  pub format: String,
  pub version: u32,
  /// "profiles" or "backup".
  pub kind: String,
  pub created_at: chrono::DateTime<Utc>,
  pub app_version: String,
  pub includes_data: bool,
  pub profiles: Vec<ManifestProfile>,
  /// The groups, statuses and tags the profiles use (all of it in a backup).
  pub library: Library,
  /// A backup carries the settings too, without tokens.
  #[serde(default)]
  pub settings: Option<Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportInput {
  pub ids: Vec<String>,
  pub path: String,
  pub password: Option<String>,
  pub include_data: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
  pub path: String,
  pub profiles: usize,
  pub bytes: u64,
}

fn skip_for(include_data: bool) -> impl Fn(&Path) -> bool {
  move |rel: &Path| {
    let first = rel.components().next().map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
    if first.ends_with(".tmp") || first == "data.unsealing" {
      return true;
    }
    if !include_data && (first == "data" || first.starts_with("data.") || first == "downloads") {
      return true;
    }
    zipdir::skip_volatile(rel)
  }
}

fn app_version() -> String {
  super::app().map(|a| a.package_info().version.to_string()).unwrap_or_default()
}

/// Settings fit to travel: no tokens, no machine-specific paths.
fn portable_settings() -> Value {
  let mut v = serde_json::to_value(settings::get()).unwrap_or(Value::Null);
  if let Value::Object(o) = &mut v {
    for k in ["githubToken", "updatePubkey", "nodePath", "launchAtLogin", "apiToken", "apiEnabled"] {
      o.remove(k);
    }
  }
  v
}

/// Write `zip_file` to `dest`, encrypting with `password` if there is one.
fn finish_file(zip_file: &Path, dest: &Path, password: Option<&str>) -> Result<u64> {
  let tmp_dest = dest.with_extension(format!("{EXTENSION}.part"));
  {
    let mut r = BufReader::new(std::fs::File::open(zip_file)?);
    let mut w = BufWriter::new(paths::create_private(&tmp_dest).with_context(|| format!("cannot write {}", dest.display()))?);
    match password {
      Some(pw) => secure::encrypt_file_with_password(pw, &mut r, &mut w)?,
      None => {
        std::io::copy(&mut r, &mut w)?;
      }
    }
    w.flush()?;
  }
  std::fs::rename(&tmp_dest, dest)?;
  Ok(dest.metadata()?.len())
}

fn write_archive(kind: &str, profiles: &[Profile], library: Library, include_data: bool, settings: Option<Value>, dest: &Path, password: Option<&str>, job: &str) -> Result<u64> {
  let manifest = Manifest {
    format: FORMAT.into(),
    version: VERSION,
    kind: kind.into(),
    created_at: Utc::now(),
    app_version: app_version(),
    includes_data: include_data,
    profiles: profiles
      .iter()
      .map(|p| ManifestProfile { id: p.id.clone(), name: p.name.clone(), engine: p.engine.clone(), locked: p.lock.is_some() })
      .collect(),
    library,
    settings,
  };
  let tmp = paths::get().temp_dir.join(format!("export-{}.zip", fresh_id()));
  let result = (|| -> Result<u64> {
    {
      let f = paths::create_private(&tmp)?;
      let mut zip = zip::ZipWriter::new(BufWriter::new(f));
      zipdir::add_bytes(&mut zip, "manifest.json", &serde_json::to_vec_pretty(&manifest)?)?;
      let skip = skip_for(include_data);
      for (i, p) in profiles.iter().enumerate() {
        zipdir::add_dir(&mut zip, &profile_dir(&p.id), &format!("profiles/{}", p.id), &skip, true)?;
        emit_job(json!({ "jobId": job, "kind": kind, "done": i + 1, "total": profiles.len(), "failed": 0 }));
      }
      zip.finish()?;
    }
    finish_file(&tmp, dest, password)
  })();
  let _ = std::fs::remove_file(&tmp);
  result
}

fn library_subset(lib: &Library, profiles: &[Profile]) -> Library {
  let groups: HashSet<&str> = profiles.iter().filter_map(|p| p.group_id.as_deref()).collect();
  let statuses: HashSet<&str> = profiles.iter().filter_map(|p| p.status_id.as_deref()).collect();
  let tags: HashSet<String> = profiles.iter().flat_map(|p| p.tags.iter().map(|t| t.to_lowercase())).collect();
  Library {
    groups: lib.groups.iter().filter(|g| groups.contains(g.id.as_str())).cloned().collect(),
    statuses: lib.statuses.iter().filter(|s| statuses.contains(s.id.as_str())).cloned().collect(),
    tags: lib.tags.iter().filter(|t| tags.contains(&t.name.to_lowercase())).cloned().collect(),
    templates: Vec::new(),
    seeded: true,
  }
}

fn dest_path(path: &str) -> Result<PathBuf> {
  let p = PathBuf::from(path);
  if !p.is_absolute() {
    bail!("[bad_request] choose where to save the file");
  }
  Ok(if p.extension().is_none() { p.with_extension(EXTENSION) } else { p })
}

pub async fn export(input: ExportInput) -> Result<ExportResult> {
  let dest = dest_path(&input.path)?;
  let (profiles, library) = {
    let store = super::store_read();
    let mut out = Vec::new();
    for id in &input.ids {
      let p = store.profiles.get(id).cloned().ok_or_else(|| coded("not_found", format!("no profile {id}")))?;
      super::require_unlocked_pub(&p)?;
      out.push(p);
    }
    let lib = library_subset(&store.library, &out);
    (out, lib)
  };
  if profiles.is_empty() {
    bail!("[bad_request] no profiles chosen");
  }
  let ids: Vec<String> = profiles.iter().map(|p| p.id.clone()).collect();
  let _busy = super::busy_guard(&ids)?;
  let job = fresh_id();
  let password = input.password.filter(|s| !s.is_empty());
  let count = profiles.len();
  let (d, inc) = (dest.clone(), input.include_data);
  let bytes = tokio::task::spawn_blocking(move || write_archive("profiles", &profiles, library, inc, None, &d, password.as_deref(), &job)).await??;
  for id in &ids {
    log_history(id, "exported", json!({ "file": dest.file_name().map(|n| n.to_string_lossy().into_owned()) }));
  }
  Ok(ExportResult { path: dest.to_string_lossy().into_owned(), profiles: count, bytes })
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BackupInput {
  pub path: String,
  pub password: Option<String>,
  pub include_data: bool,
  pub include_settings: bool,
}

pub async fn backup(input: BackupInput) -> Result<ExportResult> {
  let dest = dest_path(&input.path)?;
  let (profiles, library) = {
    let store = super::store_read();
    (store.profiles.values().cloned().collect::<Vec<_>>(), store.library.clone())
  };
  let settings = input.include_settings.then(portable_settings);
  let job = fresh_id();
  let password = input.password.filter(|s| !s.is_empty());
  let count = profiles.len();
  let d = dest.clone();
  let bytes = tokio::task::spawn_blocking(move || write_archive("backup", &profiles, library, input.include_data, settings, &d, password.as_deref(), &job)).await??;
  tracing::info!(profiles = count, bytes, "backup written");
  Ok(ExportResult { path: dest.to_string_lossy().into_owned(), profiles: count, bytes })
}

/* ------------------------------------------------------------ reading */

struct Opened {
  zip: zip::ZipArchive<std::fs::File>,
  manifest: Manifest,
  /// The decrypted copy to delete afterwards.
  temp: Option<PathBuf>,
}

impl Drop for Opened {
  fn drop(&mut self) {
    if let Some(t) = &self.temp {
      let _ = std::fs::remove_file(t);
    }
  }
}

fn open_archive(path: &Path, password: Option<&str>) -> Result<Opened> {
  let mut temp = None;
  let file = if secure::is_encrypted_file(path)? {
    let pw = password.filter(|s| !s.is_empty()).ok_or_else(|| coded("password_required", "this file is protected by a password"))?;
    let t = paths::get().temp_dir.join(format!("import-{}.zip", fresh_id()));
    let mut r = BufReader::new(std::fs::File::open(path)?);
    let mut magic = [0u8; 8];
    std::io::Read::read_exact(&mut r, &mut magic)?;
    let written = (|| -> Result<()> {
      let mut w = BufWriter::new(paths::create_private(&t)?);
      secure::decrypt_file_with_password(pw, &mut r, &mut w)?;
      w.flush()?;
      Ok(())
    })();
    if let Err(e) = written {
      let _ = std::fs::remove_file(&t);
      return Err(if e.to_string().contains("wrong password") { coded("wrong_password", "wrong password") } else { e });
    }
    temp = Some(t.clone());
    std::fs::File::open(&t)?
  } else {
    std::fs::File::open(path)?
  };
  let mut zip = zip::ZipArchive::new(file).map_err(|_| coded("bad_file", "this is not a Camou Manager file"))?;
  let manifest: Manifest = zipdir::read_entry(&mut zip, "manifest.json")?
    .and_then(|b| serde_json::from_slice(&b).ok())
    .ok_or_else(|| coded("bad_file", "this is not a Camou Manager file"))?;
  if manifest.format != FORMAT {
    bail!("[bad_file] this is not a Camou Manager file");
  }
  if manifest.version > VERSION {
    bail!("[bad_file] made by a newer version of the app; update it first");
  }
  Ok(Opened { zip, manifest, temp })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveInfo {
  pub kind: String,
  pub created_at: chrono::DateTime<Utc>,
  pub app_version: String,
  pub includes_data: bool,
  pub includes_settings: bool,
  pub profiles: Vec<ManifestProfile>,
  pub encrypted: bool,
}

/// What a file holds, to show before importing.
pub async fn inspect(path: String, password: Option<String>) -> Result<ArchiveInfo> {
  tokio::task::spawn_blocking(move || {
    let p = PathBuf::from(&path);
    let encrypted = secure::is_encrypted_file(&p)?;
    let opened = open_archive(&p, password.as_deref())?;
    let m = &opened.manifest;
    Ok(ArchiveInfo {
      kind: m.kind.clone(),
      created_at: m.created_at,
      app_version: m.app_version.clone(),
      includes_data: m.includes_data,
      includes_settings: m.settings.is_some(),
      profiles: m.profiles.clone(),
      encrypted,
    })
  })
  .await?
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ImportInput {
  pub path: String,
  pub password: Option<String>,
  /// Only these (manifest ids); empty: all.
  pub only: Vec<String>,
  /// Put the imported profiles in this group.
  pub group_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
  pub ids: Vec<String>,
  pub failed: Vec<String>,
  /// Profiles a merge restore left alone because they are here already.
  pub skipped: Vec<String>,
}

/// Merge the groups, statuses and tags a file brings with the ones here.
fn merge_library(into: &mut Library, from: &Library) {
  for g in &from.groups {
    if !into.groups.iter().any(|x| x.id == g.id) {
      let mut g = g.clone();
      g.order = into.next_order();
      into.groups.push(g);
    }
  }
  for s in &from.statuses {
    if !into.statuses.iter().any(|x| x.id == s.id) {
      into.statuses.push(s.clone());
    }
  }
  for t in &from.tags {
    if !into.tags.iter().any(|x| x.name.eq_ignore_ascii_case(&t.name)) {
      into.tags.push(t.clone());
    }
  }
  for t in &from.templates {
    if !into.templates.iter().any(|x| x.id == t.id) {
      into.templates.push(t.clone());
    }
  }
}

/// Bring profiles in from an opened file. With `keep_ids` (restoring a backup)
/// a profile keeps its id and one already here is skipped; otherwise (importing)
/// a profile whose id is taken comes in as a new copy.
fn import_profiles(opened: &mut Opened, only: &[String], group_id: Option<&str>, keep_ids: bool, job: &str) -> Result<ImportResult> {
  let mut result = ImportResult::default();
  let wanted: Vec<ManifestProfile> =
    opened.manifest.profiles.iter().filter(|p| only.is_empty() || only.contains(&p.id)).cloned().collect();
  let total = wanted.len();
  for (i, mp) in wanted.into_iter().enumerate() {
    let one = (|| -> Result<Option<String>> {
      if !super::valid_id(&mp.id) {
        bail!("bad id in file");
      }
      let exists = super::store_read().profiles.contains_key(&mp.id);
      if exists && keep_ids {
        return Ok(None);
      }
      let bytes = zipdir::read_entry(&mut opened.zip, &format!("profiles/{}/profile.json", mp.id))?.ok_or_else(|| anyhow::anyhow!("profile.json missing"))?;
      let mut p: Profile = serde_json::from_slice(&bytes)?;
      let new_id = if exists { fresh_id() } else { mp.id.clone() };
      let staging = paths::get().profiles_dir.join(format!(".importing-{new_id}"));
      let _ = std::fs::remove_dir_all(&staging);
      if let Err(e) = zipdir::extract_prefix(&mut opened.zip, &format!("profiles/{}", mp.id), &staging) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
      }
      let _ = std::fs::remove_file(staging.join("profile.json"));
      std::fs::rename(&staging, profile_dir(&new_id))?;
      p.id = new_id.clone();
      if !keep_ids {
        p.deleted_at = None;
      }
      if let Some(g) = group_id {
        p.group_id = Some(g.to_string());
      }
      if p.lock.is_some() {
        p.take_secrets();
      }
      super::sanitize_profile(&mut p);
      super::insert_imported(p, None)?;
      log_history(&new_id, "imported", json!({ "from": mp.id }));
      Ok(Some(new_id))
    })();
    match one {
      Ok(Some(id)) => result.ids.push(id),
      Ok(None) => result.skipped.push(mp.name.clone()),
      Err(e) => {
        tracing::warn!(profile = %mp.name, "import failed: {e:#}");
        result.failed.push(mp.name.clone());
      }
    }
    emit_job(json!({ "jobId": job, "kind": "import", "done": i + 1, "total": total, "failed": result.failed.len() }));
  }
  Ok(result)
}

pub async fn import(input: ImportInput) -> Result<ImportResult> {
  let job = fresh_id();
  let result = tokio::task::spawn_blocking(move || -> Result<ImportResult> {
    let mut opened = open_archive(Path::new(&input.path), input.password.as_deref())?;
    super::mutate_library(|lib, _| {
      merge_library(lib, &opened.manifest.library);
      Ok(((), Vec::new()))
    })?;
    import_profiles(&mut opened, &input.only, input.group_id.as_deref(), false, &job)
  })
  .await??;
  super::emit_all_changed(&result.ids);
  Ok(result)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RestoreInput {
  pub path: String,
  pub password: Option<String>,
  /// Replace everything (the current profiles are moved aside, not deleted)
  /// instead of adding what is missing.
  pub replace: bool,
  pub restore_settings: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
  pub ids: Vec<String>,
  pub failed: Vec<String>,
  pub skipped: Vec<String>,
  /// Where the profiles that were replaced now sit.
  pub moved_aside: Option<String>,
  pub settings_restored: bool,
}

pub async fn restore(input: RestoreInput) -> Result<RestoreResult> {
  if super::store_read().profiles.keys().any(|id| super::is_running(id)) {
    bail!("[running] close every profile before restoring a backup");
  }
  let job = fresh_id();
  tokio::task::spawn_blocking(move || -> Result<RestoreResult> {
    let mut opened = open_archive(Path::new(&input.path), input.password.as_deref())?;
    let mut moved_aside = None;
    if input.replace {
      let p = paths::get();
      let aside = p.root.join(format!("profiles-before-restore-{}", Utc::now().format("%Y%m%d-%H%M%S")));
      std::fs::rename(&p.profiles_dir, &aside).context("moving the current profiles aside")?;
      std::fs::create_dir_all(&p.profiles_dir)?;
      let lib = p.root.join("library.json");
      if lib.exists() {
        let _ = std::fs::copy(&lib, aside.join("library.json"));
      }
      moved_aside = Some(aside.to_string_lossy().into_owned());
      super::reload()?;
      super::replace_library(opened.manifest.library.clone())?;
    } else {
      super::mutate_library(|lib, _| {
        merge_library(lib, &opened.manifest.library);
        Ok(((), Vec::new()))
      })?;
    }
    let imported = import_profiles(&mut opened, &[], None, true, &job)?;
    let mut settings_restored = false;
    if input.restore_settings {
      if let Some(s) = opened.manifest.settings.clone() {
        settings::update(s)?;
        settings_restored = true;
      }
    }
    super::reload()?;
    Ok(RestoreResult { ids: imported.ids, failed: imported.failed, skipped: imported.skipped, moved_aside, settings_restored })
  })
  .await?
}
