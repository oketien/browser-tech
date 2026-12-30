//! Profiles in and out of files: export some profiles to move them to
//! another machine, back up everything, restore a backup.
//!
//! A file is a zip with manifest.json and the profile folders as they sit on
//! disk (a locked profile stays encrypted inside). With a password, the zip
//! is encrypted as a whole (see secure::encrypt_file_with_password).
//!
//! On disk a profile's secrets (notes, proxy login, 2FA) are sealed with this
//! computer's vault key, which no other computer has: the profile.json that
//! goes into a file is written from memory instead, with them in the clear,
//! so the file's password (when there is one) is what protects them and the
//! computer that imports it seals them again with its own key. A locked
//! profile's secrets travel in its secrets.enc, under its own password.
//!
//! A backup also carries the libraries (see COLLECTIONS) under `app/`, their
//! secrets in the clear the same way.

use std::collections::{BTreeMap, HashSet};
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
  /// A backup carries the libraries too (see COLLECTIONS): key -> items.
  /// Backups from before have none, and a restore leaves them alone.
  #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
  pub app_data: BTreeMap<String, usize>,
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
  /// Secrets still sealed with this computer's key (the key store did not
  /// open at start): they went into the file as they are, and only this
  /// computer can read them.
  pub sealed: usize,
}

/// Secrets of a profile or a library that did not come along from a file:
/// sealed with the vault key of the computer that made it (files from before
/// secrets travelled in the clear), or with no key here to try.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Unopened {
  /// The profile's name, or the library's key ("proxies").
  pub name: String,
  /// "notes", "proxy" or "totp" for a profile (its 2FA entries without a
  /// secret are left out); "secrets" for a library.
  pub fields: Vec<String>,
}

fn skip_for(include_data: bool) -> impl Fn(&Path) -> bool {
  move |rel: &Path| {
    let first = rel.components().next().map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
    if first.ends_with(".tmp") || first == "data.unsealing" {
      return true;
    }
    // Written from memory instead (see archived_profile).
    if rel == Path::new("profile.json") {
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

/// A profile's profile.json for a file, and how many of its secrets are still
/// sealed with this computer's key (see the module comment).
fn archived_profile(p: &Profile) -> Result<(Vec<u8>, usize)> {
  let mut doc = p.clone();
  if doc.lock.is_some() {
    doc.take_secrets();
  }
  let doc = serde_json::to_value(&doc)?;
  let sealed = crate::vault::count_sealed(&doc, super::PROFILE_SECRETS);
  Ok((serde_json::to_vec_pretty(&doc)?, sealed))
}

/// A profile.json from a file, with its secrets readable here, and what of
/// them did not come along ("notes", "proxy", "totp"). Files from before
/// secrets travelled in the clear kept them sealed with the key of the
/// computer that made them: they open only on that computer.
fn read_archived_profile(bytes: &[u8]) -> Result<(Profile, Vec<String>)> {
  let mut doc: Value = serde_json::from_slice(bytes)?;
  let unopened = crate::vault::open_foreign_fields(&mut doc, super::PROFILE_SECRETS);
  let mut p: Profile = serde_json::from_value(doc)?;
  if p.lock.is_some() {
    // Its secrets come in its secrets.enc; whatever the file left here goes.
    p.take_secrets();
    return Ok((p, Vec::new()));
  }
  // A 2FA entry without its secret makes no codes: better gone than broken.
  p.totp.retain(|t| !t.secret.is_empty());
  let mut lost: Vec<String> = Vec::new();
  for field in unopened {
    let what = field.split('.').next().unwrap_or_default().to_string();
    if !lost.contains(&what) {
      lost.push(what);
    }
  }
  Ok((p, lost))
}

#[allow(clippy::too_many_arguments)]
fn write_archive(kind: &str, profiles: &[Profile], library: Library, include_data: bool, settings: Option<Value>, with_app_data: bool, dest: &Path, password: Option<&str>, job: &str) -> Result<(u64, usize)> {
  let mut manifest = Manifest {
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
    app_data: BTreeMap::new(),
  };
  // Plain secrets pass through this file: it is the user's alone, and goes
  // as soon as the file is written (encrypted when there is a password).
  let tmp = paths::get().temp_dir.join(format!("export-{}.zip", fresh_id()));
  let result = (|| -> Result<(u64, usize)> {
    let mut sealed = 0;
    {
      let f = paths::create_private(&tmp)?;
      let mut zip = zip::ZipWriter::new(BufWriter::new(f));
      if with_app_data {
        let (counts, n) = add_app_data(&mut zip, &paths::get().root)?;
        manifest.app_data = counts;
        sealed += n;
      }
      zipdir::add_bytes(&mut zip, "manifest.json", &serde_json::to_vec_pretty(&manifest)?)?;
      let skip = skip_for(include_data);
      for (i, p) in profiles.iter().enumerate() {
        let (doc, n) = archived_profile(p)?;
        sealed += n;
        zipdir::add_bytes(&mut zip, &format!("profiles/{}/profile.json", p.id), &doc)?;
        zipdir::add_dir(&mut zip, &profile_dir(&p.id), &format!("profiles/{}", p.id), &skip, true)?;
        emit_job(json!({ "jobId": job, "kind": kind, "done": i + 1, "total": profiles.len(), "failed": 0 }));
      }
      zip.finish()?;
    }
    if sealed > 0 {
      tracing::warn!(count = sealed, "secrets the vault could not open went into the file sealed: only this computer reads them");
    }
    Ok((finish_file(&tmp, dest, password)?, sealed))
  })();
  let _ = std::fs::remove_file(&tmp);
  result
}

/* ------------------------------------------------------------ libraries */

/// A library a backup carries besides the profiles: a JSON file in the data
/// folder with a list of items that have an id, and maybe files of each item.
struct Collection {
  /// Its name in the manifest and the window.
  key: &'static str,
  /// The file, relative to the data folder.
  file: &'static str,
  /// The list's field in the file; None when the file is the list.
  list: Option<&'static str>,
  /// Fields the file keeps sealed with the vault (from the file's top).
  secrets: fn() -> &'static [&'static str],
  /// Files or folders of one item, relative to the data folder (under
  /// `folder`), that go with it.
  files: fn(&Value) -> Vec<String>,
  /// The folder those live in: set aside whole by a replace restore.
  folder: Option<&'static str>,
  /// Reads the file again and tells the window.
  reload: fn(),
}

fn no_secrets() -> &'static [&'static str] {
  &[]
}

fn no_files(_: &Value) -> Vec<String> {
  Vec::new()
}

fn tell(event: &str) {
  if let Some(app) = super::app() {
    use tauri::Emitter;
    let _ = app.emit(event, json!({}));
  }
}

/// Everything the user makes besides profiles, groups, tags and templates
/// (those are in the manifest) and the settings. Not here, on purpose: the
/// API token, the AI keys and the sync account (secrets of this computer's
/// own, like the tokens left out of the settings), logs and run history.
const COLLECTIONS: &[Collection] = &[
  Collection {
    key: "proxies",
    file: "proxies.json",
    list: None,
    secrets: || super::proxies::SECRET_FIELDS,
    files: no_files,
    folder: None,
    reload: || {
      super::proxies::load();
      tell(super::proxies::CHANGED_EVENT);
    },
  },
  Collection {
    key: "extensions",
    file: "extensions.json",
    list: None,
    secrets: no_secrets,
    files: |e| e["dir"].as_str().filter(|d| !d.is_empty()).map(|d| vec![d.to_string()]).unwrap_or_default(),
    folder: Some("extensions"),
    reload: || {
      super::extensions::load();
      tell(super::extensions::CHANGED_EVENT);
    },
  },
  Collection {
    key: "recipes",
    file: "recipes.json",
    list: Some("recipes"),
    secrets: || crate::automation::recipes::SECRET_FIELDS,
    files: no_files,
    folder: None,
    reload: || {
      crate::automation::recipes::init();
      tell(crate::automation::recipes::RECIPES_EVENT);
    },
  },
  Collection {
    key: "tables",
    file: "tables/index.json",
    list: Some("tables"),
    secrets: no_secrets,
    files: |t| t["id"].as_str().filter(|id| super::valid_id(id)).map(|id| vec![format!("tables/{id}.jsonl")]).unwrap_or_default(),
    folder: Some("tables"),
    // Read from disk each time.
    reload: || tell(crate::automation::tables::TABLES_EVENT),
  },
  Collection {
    key: "tasks",
    file: "automation-tasks.json",
    list: Some("tasks"),
    secrets: || crate::automation::tasks::SECRET_FIELDS,
    files: no_files,
    folder: None,
    reload: crate::automation::tasks::reload,
  },
  Collection {
    key: "robots",
    file: "robots.json",
    list: Some("tasks"),
    secrets: no_secrets,
    files: no_files,
    folder: None,
    reload: super::robot::reload,
  },
];

const APP_PREFIX: &str = "app";

impl Collection {
  fn path(&self, root: &Path) -> PathBuf {
    root.join(self.file)
  }

  /// `doc` with its list there (a file with none has an empty one); None
  /// when it is not this collection's shape.
  fn normalize(&self, mut doc: Value) -> Option<Value> {
    match self.list {
      None => doc.is_array().then_some(doc),
      Some(k) => {
        let o = doc.as_object_mut()?;
        let list = o.entry(k).or_insert_with(|| json!([]));
        list.is_array().then_some(doc)
      }
    }
  }

  fn items<'a>(&self, doc: &'a Value) -> &'a [Value] {
    let list = match self.list {
      None => doc,
      Some(k) => &doc[k],
    };
    list.as_array().map(Vec::as_slice).unwrap_or_default()
  }

  fn items_mut<'a>(&self, doc: &'a mut Value) -> Option<&'a mut Vec<Value>> {
    match self.list {
      None => doc.as_array_mut(),
      Some(k) => doc.get_mut(k)?.as_array_mut(),
    }
  }

  /// The file here, None when it does not read (left alone then).
  fn read_local(&self, root: &Path) -> Option<Value> {
    match std::fs::read(self.path(root)) {
      Ok(bytes) => serde_json::from_slice::<Value>(&bytes).ok().and_then(|d| self.normalize(d)),
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => self.normalize(if self.list.is_some() { json!({}) } else { json!([]) }),
      Err(_) => None,
    }
  }

  /// The item files, checked to stay inside the collection's folder.
  fn item_files(&self, item: &Value) -> Vec<String> {
    let Some(folder) = self.folder else { return Vec::new() };
    (self.files)(item).into_iter().filter(|rel| safe_rel(rel, folder)).collect()
  }
}

/// `rel` is a plain relative path inside `folder` (no "..", not the folder).
fn safe_rel(rel: &str, folder: &str) -> bool {
  let parts: Vec<std::path::Component> = Path::new(rel).components().collect();
  parts.len() >= 2
    && parts.iter().all(|c| matches!(c, std::path::Component::Normal(_)))
    && parts[0].as_os_str() == folder
}

/// Put every library into the zip under `app/`, secrets opened. Returns the
/// items of each, and how many secrets stayed sealed.
fn add_app_data<W: std::io::Write + std::io::Seek>(zip: &mut zip::ZipWriter<W>, root: &Path) -> Result<(BTreeMap<String, usize>, usize)> {
  let mut counts = BTreeMap::new();
  let mut sealed = 0;
  for c in COLLECTIONS {
    let Some(mut doc) = c.read_local(root) else {
      tracing::warn!(file = c.file, "left out of the backup: the file does not read");
      continue;
    };
    // A value sealed with a key that is gone was dropped from memory at the
    // start already: cleared here too, without counting it a second time.
    crate::vault::open_foreign_fields(&mut doc, (c.secrets)());
    sealed += crate::vault::count_sealed(&doc, (c.secrets)());
    for item in c.items(&doc) {
      for rel in c.item_files(item) {
        let src = root.join(&rel);
        let name = format!("{APP_PREFIX}/{rel}");
        if src.is_file() {
          zipdir::add_file(zip, &src, &name)?;
        } else if src.is_dir() {
          zipdir::add_dir(zip, &src, &name, &|_| false, true)?;
        }
      }
    }
    zipdir::add_bytes(zip, &format!("{APP_PREFIX}/{}", c.file), &serde_json::to_vec_pretty(&doc)?)?;
    counts.insert(c.key.to_string(), c.items(&doc).len());
  }
  Ok((counts, sealed))
}

/// Bring one item's files from the zip into the data folder, in place of
/// what is there.
fn extract_item_files(zip: &mut zip::ZipArchive<std::fs::File>, root: &Path, c: &Collection, item: &Value) -> Result<()> {
  for rel in c.item_files(item) {
    let dest = root.join(&rel);
    let name = format!("{APP_PREFIX}/{rel}");
    if dest.is_dir() {
      std::fs::remove_dir_all(&dest)?;
    }
    if !zipdir::extract_file(zip, &name, &dest)? {
      zipdir::extract_prefix(zip, &name, &dest)?;
    }
  }
  Ok(())
}

/// Ids of the items in `list`.
fn ids_of(list: &[Value]) -> HashSet<String> {
  list.iter().filter_map(|x| x["id"].as_str()).map(str::to_string).collect()
}

/// The items of `from` whose id `into` lacks, added to it; returns them.
fn merge_items(into: &mut Vec<Value>, from: &[Value]) -> Vec<Value> {
  let have = ids_of(into);
  let added: Vec<Value> = from.iter().filter(|x| x["id"].as_str().is_some_and(|id| !id.is_empty() && !have.contains(id))).cloned().collect();
  into.extend(added.iter().cloned());
  added
}

#[derive(Debug, Default)]
struct AppDataResult {
  /// Library key -> items it brought (all of them for a replace).
  restored: BTreeMap<String, usize>,
  /// Libraries that could not be restored.
  failed: Vec<String>,
  unopened: Vec<Unopened>,
}

/// Restore the libraries a backup carries into the data folder `root`: with
/// `aside` (a replace), what is here moves there and the backup's take its
/// place; otherwise the backup's items not here yet are added. The caller
/// reloads them (see reload_app_data).
fn restore_app_data(zip: &mut zip::ZipArchive<std::fs::File>, manifest: &Manifest, root: &Path, aside: Option<&Path>) -> AppDataResult {
  let mut out = AppDataResult::default();
  for c in COLLECTIONS.iter().filter(|c| manifest.app_data.contains_key(c.key)) {
    let one = (|| -> Result<(usize, bool)> {
      let bytes = zipdir::read_entry(zip, &format!("{APP_PREFIX}/{}", c.file))?.ok_or_else(|| anyhow::anyhow!("{} missing", c.file))?;
      let mut from = c.normalize(serde_json::from_slice(&bytes)?).ok_or_else(|| anyhow::anyhow!("{} is not a list", c.file))?;
      let unopened = !crate::vault::open_foreign_fields(&mut from, (c.secrets)()).is_empty();
      let (mut doc, brought) = match aside {
        Some(aside) => {
          let keep = aside.join(APP_PREFIX);
          if let Some(folder) = c.folder {
            let dir = root.join(folder);
            if dir.exists() {
              std::fs::create_dir_all(&keep)?;
              std::fs::rename(&dir, keep.join(folder)).with_context(|| format!("moving {folder} aside"))?;
            }
          }
          let file = c.path(root);
          if file.exists() {
            let to = keep.join(c.file);
            std::fs::create_dir_all(to.parent().unwrap_or(&keep))?;
            std::fs::copy(&file, &to)?;
          }
          let items = c.items(&from).to_vec();
          (from, items)
        }
        None => {
          let mut here = c.read_local(root).ok_or_else(|| anyhow::anyhow!("{} here does not read", c.file))?;
          let list = c.items_mut(&mut here).expect("normalize made the list");
          let added = merge_items(list, c.items(&from));
          (here, added)
        }
      };
      for item in &brought {
        extract_item_files(zip, root, c, item)?;
      }
      crate::vault::seal_fields(&mut doc, (c.secrets)());
      paths::write_atomic(&c.path(root), &serde_json::to_vec_pretty(&doc)?)?;
      Ok((brought.len(), unopened))
    })();
    match one {
      Ok((n, unopened)) => {
        out.restored.insert(c.key.to_string(), n);
        if unopened {
          out.unopened.push(Unopened { name: c.key.to_string(), fields: vec!["secrets".into()] });
        }
      }
      Err(e) => {
        tracing::warn!(library = c.key, "restore failed: {e:#}");
        out.failed.push(c.key.to_string());
      }
    }
  }
  out
}

/// The libraries a restore wrote, read again (and shown) by their modules.
fn reload_app_data(manifest: &Manifest) {
  for c in COLLECTIONS.iter().filter(|c| manifest.app_data.contains_key(c.key)) {
    (c.reload)();
  }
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
  let (bytes, sealed) =
    tokio::task::spawn_blocking(move || write_archive("profiles", &profiles, library, inc, None, false, &d, password.as_deref(), &job)).await??;
  for id in &ids {
    log_history(id, "exported", json!({ "file": dest.file_name().map(|n| n.to_string_lossy().into_owned()) }));
  }
  Ok(ExportResult { path: dest.to_string_lossy().into_owned(), profiles: count, bytes, sealed })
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
  let (bytes, sealed) =
    tokio::task::spawn_blocking(move || write_archive("backup", &profiles, library, input.include_data, settings, true, &d, password.as_deref(), &job)).await??;
  tracing::info!(profiles = count, bytes, "backup written");
  Ok(ExportResult { path: dest.to_string_lossy().into_owned(), profiles: count, bytes, sealed })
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
  /// The libraries a backup holds: key -> items.
  pub app_data: BTreeMap<String, usize>,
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
      app_data: m.app_data.clone(),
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
  /// Secrets that did not come along, by profile.
  pub unopened: Vec<Unopened>,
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
      let (mut p, lost) = read_archived_profile(&bytes)?;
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
      super::sanitize_profile(&mut p);
      let name = p.name.clone();
      super::insert_imported(p, None)?;
      log_history(&new_id, "imported", json!({ "from": mp.id }));
      if !lost.is_empty() {
        tracing::warn!(profile = %name, fields = ?lost, "secrets in the file could not be opened here");
        result.unopened.push(Unopened { name, fields: lost });
      }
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
  /// Secrets that did not come along, by profile or library.
  pub unopened: Vec<Unopened>,
  /// The libraries restored: key -> items brought.
  pub app_data: BTreeMap<String, usize>,
  /// Libraries that could not be restored.
  pub app_data_failed: Vec<String>,
}

pub async fn restore(input: RestoreInput) -> Result<RestoreResult> {
  if super::store_read().profiles.keys().any(|id| super::is_running(id)) {
    bail!("[running] close every profile before restoring a backup");
  }
  let job = fresh_id();
  tokio::task::spawn_blocking(move || -> Result<RestoreResult> {
    let mut opened = open_archive(Path::new(&input.path), input.password.as_deref())?;
    let mut aside = None;
    if input.replace {
      let p = paths::get();
      let dir = p.root.join(format!("profiles-before-restore-{}", Utc::now().format("%Y%m%d-%H%M%S")));
      std::fs::rename(&p.profiles_dir, &dir).context("moving the current profiles aside")?;
      std::fs::create_dir_all(&p.profiles_dir)?;
      let lib = p.root.join("library.json");
      if lib.exists() {
        let _ = std::fs::copy(&lib, dir.join("library.json"));
      }
      aside = Some(dir);
      super::reload()?;
      super::replace_library(opened.manifest.library.clone())?;
    } else {
      super::mutate_library(|lib, _| {
        merge_library(lib, &opened.manifest.library);
        Ok(((), Vec::new()))
      })?;
    }
    let mut imported = import_profiles(&mut opened, &[], None, true, &job)?;
    let data = restore_app_data(&mut opened.zip, &opened.manifest, &paths::get().root, aside.as_deref());
    reload_app_data(&opened.manifest);
    imported.unopened.extend(data.unopened);
    let mut settings_restored = false;
    if input.restore_settings {
      if let Some(s) = opened.manifest.settings.clone() {
        settings::update(s)?;
        settings_restored = true;
      }
    }
    super::reload()?;
    Ok(RestoreResult {
      ids: imported.ids,
      failed: imported.failed,
      skipped: imported.skipped,
      moved_aside: aside.map(|a| a.to_string_lossy().into_owned()),
      settings_restored,
      unopened: imported.unopened,
      app_data: data.restored,
      app_data_failed: data.failed,
    })
  })
  .await?
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::profiles::secure;
  use crate::vault::{self, PREFIX};
  use zeroize::Zeroizing;

  /// A value sealed by another computer's vault (another key).
  fn foreign(plain: &str) -> String {
    let other: secure::SecretKey = Zeroizing::new([1u8; 32]);
    format!("{PREFIX}{}", secure::b64(&secure::seal(&other, plain.as_bytes())))
  }

  fn totp(label: &str, secret: &str) -> super::super::TotpEntry {
    super::super::TotpEntry { id: label.into(), label: label.into(), secret: secret.into(), algorithm: "SHA1".into(), digits: 6, period: 30, ..Default::default() }
  }

  fn with_secrets() -> Profile {
    let mut p = Profile { id: "abc123".into(), name: "Shop".into(), notes: "<p>my notes</p>".into(), ..Default::default() };
    p.proxy.kind = "http".into();
    p.proxy.host = "10.0.0.1".into();
    p.proxy.port = 3128;
    p.proxy.username = "proxy-user-1".into();
    p.proxy.password = "proxy-pass-1".into();
    p.totp = vec![totp("acct@example.com", "JBSWY3DPEHPK3PXP")];
    p
  }

  fn temp_root(name: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("camou-archive-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    root
  }

  #[test]
  fn a_profile_goes_into_a_file_with_its_secrets_readable_by_another_computer() {
    vault::init_for_tests();
    let p = with_secrets();
    let (bytes, sealed) = archived_profile(&p).unwrap();
    let text = String::from_utf8(bytes.clone()).unwrap();
    assert_eq!(sealed, 0);
    assert!(!text.contains(PREFIX), "the file holds values sealed with this computer's key: {text}");
    assert!(text.contains("proxy-pass-1") && text.contains("JBSWY3DPEHPK3PXP") && text.contains("my notes"));
    let (back, lost) = read_archived_profile(&bytes).unwrap();
    assert!(lost.is_empty(), "{lost:?}");
    assert_eq!((back.notes.as_str(), back.proxy.username.as_str(), back.proxy.password.as_str()), ("<p>my notes</p>", "proxy-user-1", "proxy-pass-1"));
    assert_eq!(back.totp, p.totp);
  }

  #[test]
  fn a_locked_profile_leaves_its_secrets_to_secrets_enc() {
    vault::init_for_tests();
    let mut p = with_secrets();
    p.lock = Some(super::super::LockInfo { salt: "s".into(), check: "c".into(), hint: String::new(), encrypt_data: false });
    let (bytes, _) = archived_profile(&p).unwrap();
    let text = String::from_utf8(bytes.clone()).unwrap();
    assert!(!text.contains("proxy-pass-1") && !text.contains("my notes") && !text.contains("acct@example.com"), "{text}");
    let (back, lost) = read_archived_profile(&bytes).unwrap();
    assert!(back.notes.is_empty() && back.totp.is_empty() && lost.is_empty());
  }

  #[test]
  fn an_old_file_opens_what_this_key_sealed_and_names_what_it_cannot() {
    vault::init_for_tests();
    // As files were written before: profile.json as it sat on disk.
    let mut doc = serde_json::to_value(with_secrets()).unwrap();
    doc["notes"] = json!(vault::seal_str("<p>my notes</p>"));
    doc["proxy"]["username"] = json!(vault::seal_str("proxy-user-1"));
    doc["proxy"]["password"] = json!(foreign("proxy-pass-1"));
    doc["totp"] = json!([
      { "id": "a", "label": "here", "secret": vault::seal_str("JBSWY3DPEHPK3PXP"), "algorithm": "SHA1", "digits": 6, "period": 30 },
      { "id": "b", "label": "there", "secret": foreign("GEZDGNBVGY3TQOJQ"), "algorithm": "SHA1", "digits": 6, "period": 30 },
    ]);
    let (p, lost) = read_archived_profile(&serde_json::to_vec(&doc).unwrap()).unwrap();
    assert_eq!(p.notes, "<p>my notes</p>");
    assert_eq!((p.proxy.username.as_str(), p.proxy.password.as_str()), ("proxy-user-1", ""));
    assert_eq!(p.totp.iter().map(|t| (t.label.as_str(), t.secret.as_str())).collect::<Vec<_>>(), [("here", "JBSWY3DPEHPK3PXP")]);
    assert_eq!(lost, ["proxy", "totp"]);
    // Nothing sealed is left to show as "vault1:..." or to be clipped.
    assert!(!serde_json::to_string(&p).unwrap().contains(PREFIX));
  }

  #[test]
  fn item_paths_stay_inside_their_folder() {
    assert!(safe_rel("extensions/abc/1.0", "extensions"));
    assert!(safe_rel("tables/abc.jsonl", "tables"));
    assert!(!safe_rel("extensions", "extensions"));
    assert!(!safe_rel("extensions/../vault.key", "extensions"));
    assert!(!safe_rel("/etc/passwd", "extensions"));
    assert!(!safe_rel("profiles/abc", "extensions"));
  }

  fn write_json(root: &Path, rel: &str, v: Value) {
    paths::write_atomic(&root.join(rel), &serde_json::to_vec_pretty(&v).unwrap()).unwrap();
  }

  fn read_json(root: &Path, rel: &str) -> Value {
    serde_json::from_slice(&std::fs::read(root.join(rel)).unwrap()).unwrap()
  }

  /// Back up the libraries of `a`; restore them into `b`.
  fn backup_zip(a: &Path, dir: &Path) -> (PathBuf, Manifest) {
    let file = dir.join("backup.zip");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&file).unwrap());
    let (counts, sealed) = add_app_data(&mut zip, a).unwrap();
    assert_eq!(sealed, 0);
    zip.finish().unwrap();
    let manifest = Manifest {
      format: FORMAT.into(),
      version: VERSION,
      kind: "backup".into(),
      created_at: Utc::now(),
      app_version: String::new(),
      includes_data: false,
      profiles: Vec::new(),
      library: Library::default(),
      settings: None,
      app_data: counts,
    };
    (file, manifest)
  }

  #[test]
  fn a_backup_carries_every_library_and_a_restore_brings_it_back() {
    vault::init_for_tests();
    let tmp = temp_root("libraries");
    let (a, b) = (tmp.join("a"), tmp.join("b"));
    // Machine A: one of each, with secrets sealed by its vault as on disk.
    let mut proxies = json!([{ "id": "px1", "name": "Home", "kind": "http", "host": "1.2.3.4", "port": 8080, "username": "pu-123456", "password": "pp-123456", "rotateUrl": "https://rotate.example/abc" }]);
    vault::seal_fields(&mut proxies, super::super::proxies::SECRET_FIELDS);
    write_json(&a, "proxies.json", proxies);
    write_json(&a, "extensions.json", json!([{ "id": "ex1", "engine": "camoucat", "name": "Ext", "dir": "extensions/ex1/1.0" }]));
    paths::write_atomic(&a.join("extensions/ex1/1.0/manifest.json"), b"{\"name\":\"Ext\"}").unwrap();
    paths::write_atomic(&a.join("extensions/ex1/1.0/js/main.js"), b"console.log(1)").unwrap();
    write_json(&a, "recipes.json", json!({ "recipes": [{ "id": "rc1", "name": "Login", "steps": [] }] }));
    write_json(&a, "tables/index.json", json!({ "tables": [{ "id": "tb1", "name": "Accounts", "columns": ["user"], "rows": 1 }] }));
    paths::write_atomic(&a.join("tables/tb1.jsonl"), b"{\"user\":\"alice\"}\n").unwrap();
    let mut tasks = json!({ "tasks": [{ "id": "tk1", "name": "Nightly", "kind": "recipe", "notify": { "kind": "telegram", "token": "123456:bot-token-xyz", "url": "" } }] });
    vault::seal_fields(&mut tasks, crate::automation::tasks::SECRET_FIELDS);
    write_json(&a, "automation-tasks.json", tasks);
    write_json(&a, "robots.json", json!({ "tasks": [{ "id": "rb1", "name": "Warm up", "urls": ["https://example.com"] }] }));

    let (file, manifest) = backup_zip(&a, &tmp);
    assert_eq!(
      manifest.app_data,
      [("extensions", 1), ("proxies", 1), ("recipes", 1), ("robots", 1), ("tables", 1), ("tasks", 1)].into_iter().map(|(k, n)| (k.to_string(), n)).collect::<BTreeMap<_, _>>()
    );
    // Inside the file the secrets are plain (the file's password protects them).
    let mut zip = zip::ZipArchive::new(std::fs::File::open(&file).unwrap()).unwrap();
    let inside = String::from_utf8(zipdir::read_entry(&mut zip, "app/proxies.json").unwrap().unwrap()).unwrap();
    assert!(inside.contains("pp-123456") && !inside.contains(PREFIX), "{inside}");

    // Machine B, empty: a merge restore brings everything.
    let r = restore_app_data(&mut zip, &manifest, &b, None);
    assert!(r.failed.is_empty() && r.unopened.is_empty(), "{r:?}");
    assert_eq!(r.restored, manifest.app_data);
    let px = read_json(&b, "proxies.json");
    assert!(px[0]["password"].as_str().unwrap().starts_with(PREFIX), "restored secrets are sealed again: {px}");
    let (px, _) = vault::from_slice_sealed::<Value>(&std::fs::read(b.join("proxies.json")).unwrap(), super::super::proxies::SECRET_FIELDS).unwrap();
    assert_eq!((px[0]["username"].as_str(), px[0]["password"].as_str(), px[0]["rotateUrl"].as_str()), (Some("pu-123456"), Some("pp-123456"), Some("https://rotate.example/abc")));
    let (tk, _) = vault::from_slice_sealed::<Value>(&std::fs::read(b.join("automation-tasks.json")).unwrap(), crate::automation::tasks::SECRET_FIELDS).unwrap();
    assert_eq!(tk["tasks"][0]["notify"]["token"], "123456:bot-token-xyz");
    assert_eq!(std::fs::read(b.join("extensions/ex1/1.0/js/main.js")).unwrap(), b"console.log(1)");
    assert_eq!(std::fs::read(b.join("tables/tb1.jsonl")).unwrap(), b"{\"user\":\"alice\"}\n");
    assert_eq!(read_json(&b, "recipes.json")["recipes"][0]["id"], "rc1");
    assert_eq!(read_json(&b, "robots.json")["tasks"][0]["id"], "rb1");
    assert_eq!(read_json(&b, "tables/index.json")["tables"][0]["name"], "Accounts");

    // A second merge adds nothing: what is here stays as it is.
    write_json(&b, "recipes.json", json!({ "recipes": [{ "id": "rc1", "name": "Changed here", "steps": [] }, { "id": "rc2", "name": "Only here", "steps": [] }] }));
    let r = restore_app_data(&mut zip, &manifest, &b, None);
    assert!(r.restored.values().all(|n| *n == 0), "{r:?}");
    let here = read_json(&b, "recipes.json");
    let names: Vec<&str> = here["recipes"].as_array().unwrap().iter().map(|x| x["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["Changed here", "Only here"]);

    // A replace makes it exactly the backup and keeps what was here aside.
    let aside = tmp.join("aside");
    std::fs::create_dir_all(&aside).unwrap();
    paths::write_atomic(&b.join("extensions/zz/2.0/manifest.json"), b"{}").unwrap();
    let r = restore_app_data(&mut zip, &manifest, &b, Some(&aside));
    assert!(r.failed.is_empty(), "{r:?}");
    assert_eq!(read_json(&b, "recipes.json")["recipes"].as_array().unwrap().len(), 1);
    assert_eq!(read_json(&aside, "app/recipes.json")["recipes"].as_array().unwrap().len(), 2);
    assert!(aside.join("app/extensions/zz/2.0/manifest.json").is_file() && !b.join("extensions/zz").exists());
    assert!(b.join("extensions/ex1/1.0/manifest.json").is_file() && b.join("tables/tb1.jsonl").is_file());
    let _ = std::fs::remove_dir_all(&tmp);
  }

  #[test]
  fn a_backup_from_another_computer_reports_library_secrets_it_cannot_open() {
    vault::init_for_tests();
    let tmp = temp_root("foreign");
    let (a, b) = (tmp.join("a"), tmp.join("b"));
    // What an older version could have put in: a value sealed elsewhere.
    write_json(&a, "proxies.json", json!([{ "id": "px1", "kind": "http", "host": "1.2.3.4", "port": 1, "password": foreign("pp-123456") }]));
    let file = tmp.join("old.zip");
    {
      let mut zip = zip::ZipWriter::new(std::fs::File::create(&file).unwrap());
      zipdir::add_bytes(&mut zip, "app/proxies.json", &std::fs::read(a.join("proxies.json")).unwrap()).unwrap();
      zip.finish().unwrap();
    }
    let (_, mut manifest) = backup_zip(&a, &tmp);
    manifest.app_data = [("proxies".to_string(), 1)].into_iter().collect();
    let mut zip = zip::ZipArchive::new(std::fs::File::open(&file).unwrap()).unwrap();
    let r = restore_app_data(&mut zip, &manifest, &b, None);
    assert_eq!(r.restored.get("proxies"), Some(&1));
    assert_eq!(r.unopened.iter().map(|u| (u.name.as_str(), u.fields.clone())).collect::<Vec<_>>(), [("proxies", vec!["secrets".to_string()])]);
    assert_eq!(read_json(&b, "proxies.json")[0]["password"], "");
    let _ = std::fs::remove_dir_all(&tmp);
  }

  /// Export, back up, import and restore for real. It sets the process-wide
  /// data folder, so it runs alone: `cargo test --lib archive -- --ignored`.
  #[test]
  #[ignore = "sets the process-wide data folder: run alone with --ignored"]
  fn profiles_and_libraries_go_to_another_computer_and_back() {
    use super::super as profiles;
    vault::init_for_tests();
    let root = temp_root("round-trip");
    paths::init(root.clone()).unwrap();
    assert_eq!(paths::get().root, root, "another test set the data folder first: run this one alone");
    crate::settings::load();
    profiles::load().unwrap();

    // A profile and a library proxy, sealed on disk as the app keeps them.
    let mut p = with_secrets();
    p.id = profiles::fresh_id();
    profiles::insert_imported(p.clone(), None).unwrap();
    let disk = std::fs::read_to_string(profile_dir(&p.id).join("profile.json")).unwrap();
    assert!(!disk.contains("proxy-pass-1") && disk.contains(PREFIX), "{disk}");
    let mut proxies = json!([{ "id": "px1", "name": "Home", "kind": "http", "host": "1.2.3.4", "port": 8080, "username": "pu-123456", "password": "pp-123456" }]);
    vault::seal_fields(&mut proxies, profiles::proxies::SECRET_FIELDS);
    write_json(&root, "proxies.json", proxies);
    profiles::proxies::load();

    let mine = vec![profiles::get(&p.id).unwrap()];
    let plain = root.join("plain.camou");
    let (_, sealed) = write_archive("profiles", &mine, Library::default(), true, None, false, &plain, None, "job").unwrap();
    assert_eq!(sealed, 0);
    let backup = root.join("backup.camou");
    write_archive("backup", &mine, Library::default(), true, None, true, &backup, Some("pw-1234"), "job").unwrap();
    let mut opened = open_archive(&plain, None).unwrap();
    let inside = String::from_utf8(zipdir::read_entry(&mut opened.zip, &format!("profiles/{}/profile.json", p.id)).unwrap().unwrap()).unwrap();
    assert!(inside.contains("proxy-pass-1") && inside.contains("JBSWY3DPEHPK3PXP") && !inside.contains(PREFIX), "{inside}");
    let protected = std::fs::read(&backup).unwrap();
    assert!(protected.starts_with(b"CAMOUENC"));
    assert!(!protected.windows(9).any(|w| w == b"pp-123456" || w == b"proxy-pas"), "the protected backup shows a secret");

    // Everything goes (as on another computer), then the file comes in.
    std::fs::remove_dir_all(profile_dir(&p.id)).unwrap();
    std::fs::remove_file(root.join("proxies.json")).unwrap();
    profiles::reload().unwrap();
    profiles::proxies::load();
    let r = import_profiles(&mut opened, &[], None, false, "job").unwrap();
    assert_eq!((r.ids.clone(), r.unopened.len()), (vec![p.id.clone()], 0), "{r:?}");
    let has_secrets = |when: &str| {
      let q = profiles::get(&p.id).unwrap();
      assert_eq!((q.notes.as_str(), q.proxy.username.as_str(), q.proxy.password.as_str()), ("<p>my notes</p>", "proxy-user-1", "proxy-pass-1"), "{when}");
      assert_eq!(profiles::totp_codes(&p.id).unwrap().len(), 1, "{when}");
    };
    has_secrets("right after the import");
    let disk = std::fs::read_to_string(profile_dir(&p.id).join("profile.json")).unwrap();
    assert!(!disk.contains("proxy-pass-1") && disk.contains(PREFIX), "sealed again on disk: {disk}");
    profiles::reload().unwrap();
    has_secrets("after reading the folder again");

    // A replace restore of the backup brings the library proxy back too.
    let r = tauri::async_runtime::block_on(restore(RestoreInput { path: backup.to_string_lossy().into_owned(), password: Some("pw-1234".into()), replace: true, restore_settings: false })).unwrap();
    assert_eq!(r.ids, [p.id.clone()]);
    assert!(r.app_data.get("proxies") == Some(&1) && r.app_data_failed.is_empty() && r.unopened.is_empty(), "{r:?}");
    has_secrets("after the restore");
    let px = profiles::proxies::get("px1").expect("the library proxy is back");
    assert_eq!((px.username.as_str(), px.password.as_str()), ("pu-123456", "pp-123456"));
    let _ = std::fs::remove_dir_all(&root);
  }
}
