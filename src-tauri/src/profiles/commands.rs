//! Profile commands the window calls.

use chrono::Utc;
use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use super::archive;
use super::library::{Bookmark, Group, Library, Status, Tag, Template};
use super::{coded, CreateInput, PasswordInput, ProfileSettings};
use crate::commands::{err, SETTINGS_EVENT};
use crate::settings;

type CmdResult<T> = Result<T, String>;

#[tauri::command]
pub fn profiles_list() -> Vec<Value> {
  super::list()
}

#[tauri::command]
pub fn library_get() -> Library {
  super::library()
}

#[tauri::command]
pub async fn profiles_create(input: CreateInput) -> CmdResult<super::JobResult> {
  super::create(input).await.map_err(err)
}

#[tauri::command]
pub fn profiles_cancel_job(job_id: String) {
  super::cancel_job(&job_id);
}

#[tauri::command]
pub async fn profiles_update(id: String, patch: Value) -> CmdResult<Value> {
  super::update(&id, patch).await.map_err(err)
}

#[tauri::command]
pub fn profiles_bulk_update(ids: Vec<String>, patch: super::BulkPatch) -> CmdResult<super::BulkResult> {
  super::bulk_update(&ids, patch).map_err(err)
}

#[tauri::command]
pub fn profiles_reorder(ids: Vec<String>) -> CmdResult<()> {
  super::reorder(&ids).map_err(err)
}

#[tauri::command]
pub async fn profiles_clone(input: super::CloneInput) -> CmdResult<super::JobResult> {
  super::clone_profile(input).await.map_err(err)
}

#[tauri::command]
pub async fn profiles_regenerate(ids: Vec<String>, os: Option<String>) -> CmdResult<super::BulkResult> {
  let mut result = super::BulkResult::default();
  let mut last_err = None;
  for id in ids {
    match super::regenerate(&id, os.clone()).await {
      Ok(_) => result.updated.push(id),
      Err(e) => {
        last_err = Some(e.to_string());
        result.skipped.push(id);
      }
    }
  }
  if result.updated.is_empty() {
    if let Some(e) = last_err {
      return Err(err(e));
    }
  }
  Ok(result)
}

#[tauri::command]
pub async fn profiles_switch_engine(ids: Vec<String>, engine: String, version: Option<String>) -> CmdResult<super::BulkResult> {
  let mut result = super::BulkResult::default();
  let mut last_err = None;
  for id in ids {
    match super::switch_engine(&id, &engine, version.clone()).await {
      Ok(_) => result.updated.push(id),
      Err(e) => {
        last_err = Some(e.to_string());
        result.skipped.push(id);
      }
    }
  }
  if result.updated.is_empty() {
    if let Some(e) = last_err {
      return Err(err(e));
    }
  }
  Ok(result)
}

#[tauri::command]
pub fn profiles_trash(ids: Vec<String>) -> CmdResult<super::BulkResult> {
  super::trash(&ids).map_err(err)
}

#[tauri::command]
pub fn profiles_restore(ids: Vec<String>) -> CmdResult<super::BulkResult> {
  super::restore(&ids).map_err(err)
}

#[tauri::command]
pub fn profiles_delete(ids: Vec<String>) -> CmdResult<super::BulkResult> {
  super::delete_permanently(&ids).map_err(err)
}

#[tauri::command]
pub fn profiles_empty_trash() -> CmdResult<super::BulkResult> {
  super::empty_trash().map_err(err)
}

#[tauri::command]
pub async fn profiles_unlock(id: String, password: String) -> CmdResult<Value> {
  super::unlock(&id, password).await.map_err(err)
}

#[tauri::command]
pub fn profiles_lock(ids: Vec<String>) -> CmdResult<()> {
  super::lock_now(&ids).map_err(err)
}

#[tauri::command]
pub fn profiles_lock_all() -> CmdResult<()> {
  super::lock_all().map_err(err)
}

#[tauri::command]
pub async fn profiles_set_password(input: PasswordInput) -> CmdResult<Value> {
  super::set_password(input).await.map_err(err)
}

#[tauri::command]
pub fn profiles_totp_add(id: String, input: String, label: String) -> CmdResult<Value> {
  super::totp_add(&id, &input, &label).map_err(err)
}

#[tauri::command]
pub fn profiles_totp_remove(id: String, entry: String) -> CmdResult<Value> {
  super::totp_remove(&id, &entry).map_err(err)
}

#[tauri::command]
pub fn profiles_totp_codes(id: String) -> CmdResult<Vec<super::TotpCode>> {
  super::totp_codes(&id).map_err(err)
}

#[tauri::command]
pub fn profiles_history(id: String, limit: Option<usize>) -> CmdResult<Vec<super::HistoryEntry>> {
  super::history(&id, limit.unwrap_or(500)).map_err(err)
}

#[tauri::command]
pub fn profiles_screenshot(id: String) -> CmdResult<Option<String>> {
  super::screenshot(&id).map_err(err)
}

#[tauri::command]
pub async fn profiles_data_usage(id: String) -> CmdResult<Value> {
  super::data_usage(&id).await.map_err(err)
}

#[tauri::command]
pub async fn profiles_clear_data(id: String, kinds: Vec<String>) -> CmdResult<Value> {
  super::clear_data(&id, kinds).await.map_err(err)
}

#[tauri::command]
pub fn profiles_using_build(engine: String, build: String) -> Vec<String> {
  super::using_build(&engine, &build)
}

#[tauri::command]
pub fn profiles_folder(id: String) -> CmdResult<String> {
  if !super::valid_id(&id) {
    return Err(err("bad profile id"));
  }
  Ok(super::profile_dir(&id).to_string_lossy().into_owned())
}

/* ------------------------------------------------------------ files */

#[tauri::command]
pub async fn profiles_export(input: archive::ExportInput) -> CmdResult<archive::ExportResult> {
  archive::export(input).await.map_err(err)
}

#[tauri::command]
pub async fn profiles_backup(input: archive::BackupInput) -> CmdResult<archive::ExportResult> {
  archive::backup(input).await.map_err(err)
}

#[tauri::command]
pub async fn profiles_inspect_file(path: String, password: Option<String>) -> CmdResult<archive::ArchiveInfo> {
  archive::inspect(path, password).await.map_err(err)
}

#[tauri::command]
pub async fn profiles_import(input: archive::ImportInput) -> CmdResult<archive::ImportResult> {
  archive::import(input).await.map_err(err)
}

#[tauri::command]
pub async fn profiles_restore_backup(app: AppHandle, input: archive::RestoreInput) -> CmdResult<archive::RestoreResult> {
  let result = archive::restore(input).await.map_err(err)?;
  if result.settings_restored {
    let _ = app.emit(SETTINGS_EVENT, settings::get());
  }
  Ok(result)
}

/* ------------------------------------------------------------ library */

fn new_id() -> String {
  super::fresh_id()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupInput {
  pub id: Option<String>,
  pub name: String,
  pub color: Option<String>,
  /// For a new group: the team it is a folder of (J2).
  #[serde(default)]
  pub team: Option<String>,
  /// Let its profiles open without a proxy under the launch guard; absent: unchanged.
  #[serde(default)]
  pub allow_direct: Option<bool>,
}

#[tauri::command]
pub fn groups_save(input: GroupInput) -> CmdResult<Group> {
  if let Some(team) = input.team.as_deref().filter(|_| input.id.is_none()) {
    if !crate::sync::team_manages(team) {
      return Err(err(coded("team_forbidden", "only the team's owner and admins make its folders")));
    }
  }
  super::mutate_library(|lib, _| {
    let name = input.name.trim().to_string();
    if name.is_empty() {
      return Err(coded("bad_request", "the group needs a name"));
    }
    let group = match input.id.as_deref().and_then(|id| lib.groups.iter_mut().find(|g| g.id == id)) {
      Some(g) => {
        g.name = name;
        if let Some(c) = input.color {
          g.color = c;
        }
        if let Some(a) = input.allow_direct {
          g.allow_direct = a;
        }
        g.clone()
      }
      None => {
        let g = Group {
          id: new_id(),
          name,
          color: input.color.unwrap_or_else(|| super::library::PALETTE[lib.groups.len() % super::library::PALETTE.len()].into()),
          order: lib.next_order(),
          team: input.team.clone(),
          allow_direct: input.allow_direct.unwrap_or(false),
          ..Default::default()
        };
        lib.groups.push(g.clone());
        g
      }
    };
    Ok((group, Vec::new()))
  })
  .map_err(err)
}

/// Delete a group. Its profiles move to `move_to` (another group, or none),
/// or go to the trash with `trash_profiles`.
#[tauri::command]
pub fn groups_delete(id: String, move_to: Option<String>, trash_profiles: bool) -> CmdResult<()> {
  let mut to_trash = Vec::new();
  super::mutate_library(|lib, profiles| {
    lib.groups.retain(|g| g.id != id);
    let target = move_to.filter(|m| lib.has_group(m));
    let mut touched = Vec::new();
    for p in profiles.values_mut().filter(|p| p.group_id.as_deref() == Some(id.as_str())) {
      p.group_id = target.clone();
      super::keep_space(p, None, lib);
      touched.push(p.id.clone());
      if trash_profiles {
        to_trash.push(p.id.clone());
      }
    }
    Ok(((), touched))
  })
  .map_err(err)?;
  if !to_trash.is_empty() {
    super::trash(&to_trash).map_err(err)?;
  }
  Ok(())
}

#[tauri::command]
pub fn groups_reorder(ids: Vec<String>) -> CmdResult<()> {
  super::mutate_library(|lib, _| {
    for g in &mut lib.groups {
      if let Some(i) = ids.iter().position(|x| x == &g.id) {
        g.order = i as f64;
      }
    }
    Ok(((), Vec::new()))
  })
  .map_err(err)
}

#[tauri::command]
pub fn groups_set_bookmarks(id: String, bookmarks: Vec<Bookmark>) -> CmdResult<Group> {
  super::mutate_library(|lib, _| {
    let g = lib.groups.iter_mut().find(|g| g.id == id).ok_or_else(|| coded("not_found", "no such group"))?;
    g.bookmarks = bookmarks
      .into_iter()
      .take(2000)
      .map(|mut b| {
        if b.id.is_empty() {
          b.id = new_id();
        }
        b
      })
      .collect();
    Ok((g.clone(), Vec::new()))
  })
  .map_err(err)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusInput {
  pub id: Option<String>,
  pub name: String,
  pub color: String,
}

#[tauri::command]
pub fn statuses_save(input: StatusInput) -> CmdResult<Status> {
  super::mutate_library(|lib, _| {
    let name = input.name.trim().to_string();
    if name.is_empty() {
      return Err(coded("bad_request", "the status needs a name"));
    }
    let status = match input.id.as_deref().and_then(|id| lib.statuses.iter_mut().find(|s| s.id == id)) {
      Some(s) => {
        s.name = name;
        s.color = input.color;
        s.clone()
      }
      None => {
        let order = lib.statuses.iter().map(|s| s.order).fold(-1.0, f64::max) + 1.0;
        let s = Status { id: new_id(), name, color: input.color, order };
        lib.statuses.push(s.clone());
        s
      }
    };
    Ok((status, Vec::new()))
  })
  .map_err(err)
}

#[tauri::command]
pub fn statuses_delete(id: String) -> CmdResult<()> {
  super::mutate_library(|lib, profiles| {
    lib.statuses.retain(|s| s.id != id);
    let mut touched = Vec::new();
    for p in profiles.values_mut().filter(|p| p.status_id.as_deref() == Some(id.as_str())) {
      p.status_id = None;
      touched.push(p.id.clone());
    }
    Ok(((), touched))
  })
  .map_err(err)
}

#[tauri::command]
pub fn statuses_reorder(ids: Vec<String>) -> CmdResult<()> {
  super::mutate_library(|lib, _| {
    for s in &mut lib.statuses {
      if let Some(i) = ids.iter().position(|x| x == &s.id) {
        s.order = i as f64;
      }
    }
    Ok(((), Vec::new()))
  })
  .map_err(err)
}

/// Add or change a tag; renaming it renames it on every profile.
#[tauri::command]
pub fn tags_save(name: String, color: String, old_name: Option<String>) -> CmdResult<Tag> {
  super::mutate_library(|lib, profiles| {
    let name = name.trim().chars().take(50).collect::<String>();
    if name.is_empty() {
      return Err(coded("bad_request", "the tag needs a name"));
    }
    let old = old_name.map(|o| o.trim().to_string()).filter(|o| !o.is_empty()).unwrap_or_else(|| name.clone());
    let mut touched = Vec::new();
    if old != name {
      for p in profiles.values_mut() {
        if p.tags.iter().any(|t| t.eq_ignore_ascii_case(&old)) {
          let mut tags: Vec<String> = Vec::new();
          for t in &p.tags {
            let t = if t.eq_ignore_ascii_case(&old) { name.clone() } else { t.clone() };
            if !tags.iter().any(|x| x.eq_ignore_ascii_case(&t)) {
              tags.push(t);
            }
          }
          p.tags = tags;
          touched.push(p.id.clone());
        }
      }
      // Renaming onto an existing tag merges the two.
      if !old.eq_ignore_ascii_case(&name) {
        lib.tags.retain(|t| !t.name.eq_ignore_ascii_case(&name));
      }
    }
    let tag = match lib.tags.iter_mut().find(|t| t.name.eq_ignore_ascii_case(&old)) {
      Some(t) => {
        t.name = name;
        t.color = color;
        t.clone()
      }
      None => {
        let t = Tag { name, color };
        lib.tags.push(t.clone());
        t
      }
    };
    Ok((tag, touched))
  })
  .map_err(err)
}

#[tauri::command]
pub fn tags_delete(name: String) -> CmdResult<()> {
  super::mutate_library(|lib, profiles| {
    lib.tags.retain(|t| !t.name.eq_ignore_ascii_case(&name));
    let mut touched = Vec::new();
    for p in profiles.values_mut() {
      let before = p.tags.len();
      p.tags.retain(|t| !t.eq_ignore_ascii_case(&name));
      if p.tags.len() != before {
        touched.push(p.id.clone());
      }
    }
    Ok(((), touched))
  })
  .map_err(err)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateInput {
  pub id: Option<String>,
  pub name: String,
  pub settings: ProfileSettings,
  #[serde(default)]
  pub count: u32,
  #[serde(default)]
  pub name_pattern: String,
}

#[tauri::command]
pub fn templates_save(input: TemplateInput) -> CmdResult<Template> {
  super::mutate_library(|lib, _| {
    let name = input.name.trim().to_string();
    if name.is_empty() {
      return Err(coded("bad_request", "the template needs a name"));
    }
    let mut settings = input.settings;
    // A template never carries secrets of the profile it came from.
    settings.notes = String::new();
    let now = Utc::now();
    let t = match input.id.as_deref().and_then(|id| lib.templates.iter_mut().find(|t| t.id == id)) {
      Some(t) => {
        t.name = name;
        t.settings = settings;
        t.count = input.count.max(1);
        t.name_pattern = input.name_pattern;
        t.updated_at = now;
        t.clone()
      }
      None => {
        let t = Template { id: new_id(), name, settings, count: input.count.max(1), name_pattern: input.name_pattern, created_at: now, updated_at: now };
        lib.templates.push(t.clone());
        t
      }
    };
    Ok((t, Vec::new()))
  })
  .map_err(err)
}

#[tauri::command]
pub fn templates_delete(id: String) -> CmdResult<()> {
  super::mutate_library(|lib, _| {
    lib.templates.retain(|t| t.id != id);
    Ok(((), Vec::new()))
  })
  .map_err(err)
}

#[tauri::command]
pub async fn fingerprint_os_targets() -> CmdResult<Value> {
  crate::engine::get()
    .call("fingerprint.osTargets", Value::Null, std::time::Duration::from_secs(30))
    .await
    .map_err(err)
}

/* ------------------------------------------------------------ running */

#[tauri::command]
pub async fn profile_launch(id: String) -> CmdResult<Value> {
  super::launcher::launch(&id).await.map_err(err)
}

/// Open several profiles, a few at a time; each failure is reported, not fatal.
#[tauri::command]
pub async fn profiles_launch_many(ids: Vec<String>, parallel: Option<usize>) -> CmdResult<Vec<Value>> {
  let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(parallel.unwrap_or(3).clamp(1, 10)));
  let mut set = tokio::task::JoinSet::new();
  for id in ids {
    let gate = gate.clone();
    set.spawn(async move {
      let _permit = gate.acquire_owned().await;
      match super::launcher::launch(&id).await {
        Ok(_) => serde_json::json!({ "id": id, "ok": true }),
        Err(e) => serde_json::json!({ "id": id, "ok": false, "error": err(e) }),
      }
    });
  }
  let mut results = Vec::new();
  while let Some(r) = set.join_next().await {
    if let Ok(v) = r {
      results.push(v);
    }
  }
  Ok(results)
}

#[tauri::command]
pub async fn profile_close(id: String) -> CmdResult<()> {
  super::launcher::close(&id).await.map_err(err)
}

#[tauri::command]
pub async fn profile_kill(id: String) -> CmdResult<()> {
  super::launcher::kill(&id).await.map_err(err)
}

#[tauri::command]
pub async fn profiles_close_many(ids: Vec<String>) -> CmdResult<()> {
  let mut set = tokio::task::JoinSet::new();
  for id in ids {
    set.spawn(async move { super::launcher::close(&id).await });
  }
  let mut first_error = None;
  while let Some(r) = set.join_next().await {
    if let Ok(Err(e)) = r {
      first_error.get_or_insert(e);
    }
  }
  first_error.map_or(Ok(()), |e| Err(err(e)))
}

#[tauri::command]
pub async fn profile_control(id: String, action: String, params: Option<Value>) -> CmdResult<Value> {
  super::launcher::control(&id, &action, params.unwrap_or(Value::Null)).await.map_err(err)
}

#[tauri::command]
pub async fn profile_check(id: String, lookup: bool) -> CmdResult<Value> {
  super::launcher::check(&id, lookup).await.map_err(err)
}

/* ------------------------------------------------------------ import (34) */

#[tauri::command]
pub async fn profiles_import_sources() -> CmdResult<Value> {
  super::importer::sources().await.map_err(err)
}

#[tauri::command]
pub async fn profiles_import_browsers(input: super::importer::BrowserImport) -> CmdResult<Value> {
  super::importer::from_browsers(input).await.map_err(err)
}

#[tauri::command]
pub async fn profiles_preview_import_file(path: String) -> CmdResult<Value> {
  super::importer::preview_file(&path).await.map_err(err)
}

#[tauri::command]
pub async fn profiles_import_file(input: super::importer::FileImport) -> CmdResult<Value> {
  super::importer::from_file(input).await.map_err(err)
}

/* ------------------------------------------------------------ proxy library (53 to 57) */

#[tauri::command]
pub fn proxies_list() -> Vec<Value> {
  super::proxies::list()
}

#[tauri::command]
pub async fn proxies_save(entry: super::proxies::ProxyEntry) -> CmdResult<super::proxies::ProxyEntry> {
  super::proxies::save_entry(entry).await.map_err(err)
}

#[tauri::command]
pub fn proxies_delete(ids: Vec<String>) -> CmdResult<usize> {
  super::proxies::delete(&ids).map_err(err)
}

#[tauri::command]
pub fn proxies_set_group(ids: Vec<String>, group: String) -> CmdResult<()> {
  super::proxies::set_group(&ids, &group).map_err(err)
}

#[tauri::command]
pub async fn proxies_import(input: super::proxies::ImportInput) -> CmdResult<Value> {
  super::proxies::import(input).await.map_err(err)
}

#[tauri::command]
pub fn proxies_read_certificate(path: String) -> CmdResult<Vec<String>> {
  super::proxies::read_certificate(&path).map_err(err)
}

#[tauri::command]
pub async fn proxies_describe(text: String) -> CmdResult<Value> {
  super::proxies::describe_text(&text).await.map_err(err)
}

#[tauri::command]
pub fn proxies_export(ids: Vec<String>, format: String) -> String {
  super::proxies::export(&ids, &format)
}

#[tauri::command]
pub fn proxies_read_file(path: String) -> CmdResult<String> {
  super::proxies::read_list_file(&path).map_err(err)
}

#[tauri::command]
pub fn proxies_export_file(ids: Vec<String>, format: String, path: String) -> CmdResult<usize> {
  super::proxies::export_file(&ids, &format, &path).map_err(err)
}

#[tauri::command]
pub async fn proxies_check(ids: Vec<String>, lookup: bool) -> CmdResult<Value> {
  super::proxies::check(ids, lookup).await.map_err(err)
}

#[tauri::command]
pub async fn proxies_check_settings(proxy: super::model::ProxySettings) -> CmdResult<Value> {
  super::proxies::check_one(&proxy, true).await.map_err(err)
}

#[tauri::command]
pub fn proxies_assign(input: super::proxies::AssignInput) -> CmdResult<super::BulkResult> {
  super::proxies::assign(input).map_err(err)
}

/* ------------------------------------------------------------ cookies and site data (group G) */

#[tauri::command]
pub async fn cookies_list(id: String, expired: bool) -> CmdResult<Value> {
  super::sitedata::cookies_list(&id, expired).await.map_err(err)
}

#[tauri::command]
pub async fn cookies_write(id: String, change: super::sitedata::CookieWrite) -> CmdResult<Value> {
  super::sitedata::cookies_write(&id, change).await.map_err(err)
}

#[tauri::command]
pub async fn cookies_copy(input: super::sitedata::CookieCopy) -> CmdResult<Value> {
  super::sitedata::cookies_copy(input).await.map_err(err)
}

#[tauri::command]
pub async fn cookies_check(ids: Vec<String>, soon_days: u32) -> CmdResult<Vec<Value>> {
  super::sitedata::cookies_check(ids, soon_days).await.map_err(err)
}

#[tauri::command]
pub async fn cookies_export_file(id: String, cookies: Option<Vec<Value>>, format: String, path: String) -> CmdResult<usize> {
  super::sitedata::cookies_export_file(&id, cookies, &format, path.into()).await.map_err(err)
}

#[tauri::command]
pub async fn cookies_export_many(ids: Vec<String>, format: String, dir: String) -> CmdResult<Value> {
  super::sitedata::cookies_export_many(ids, &format, dir.into()).await.map_err(err)
}

#[tauri::command]
pub async fn storage_origins(id: String) -> CmdResult<Value> {
  super::sitedata::storage_origins(&id).await.map_err(err)
}

#[tauri::command]
pub async fn storage_local_get(id: String, origin: String) -> CmdResult<Value> {
  super::sitedata::storage_local_get(&id, &origin).await.map_err(err)
}

#[tauri::command]
pub async fn storage_call(id: String, method: String, params: Value) -> CmdResult<Value> {
  super::sitedata::storage_call(&id, &method, params).await.map_err(err)
}

#[tauri::command]
pub fn robot_list() -> Value {
  super::robot::list()
}

#[tauri::command]
pub fn robot_save(task: super::robot::Task) -> CmdResult<Value> {
  super::robot::save_task(task).map_err(err)
}

#[tauri::command]
pub fn robot_delete(id: String) -> CmdResult<()> {
  super::robot::delete(&id).map_err(err)
}

#[tauri::command]
pub fn robot_set_enabled(id: String, enabled: bool) -> CmdResult<()> {
  super::robot::set_enabled(&id, enabled).map_err(err)
}

#[tauri::command]
pub fn robot_start(id: String) -> CmdResult<()> {
  super::robot::start(&id).map_err(err)
}

#[tauri::command]
pub fn robot_stop(id: String) {
  super::robot::stop(&id);
}

#[tauri::command]
pub fn robot_log(limit: usize) -> Vec<super::robot::Entry> {
  super::robot::log(limit)
}

#[tauri::command]
pub fn robot_clear_log() -> CmdResult<()> {
  super::robot::clear_log().map_err(err)
}

#[tauri::command]
pub fn extensions_list() -> Vec<Value> {
  super::extensions::list()
}

#[tauri::command]
pub async fn extensions_search(query: String, page: u32) -> CmdResult<Value> {
  super::extensions::search(&query, page).await.map_err(err)
}

#[tauri::command]
pub async fn extensions_add(input: super::extensions::AddInput) -> CmdResult<super::extensions::ExtensionEntry> {
  super::extensions::add(input).await.map_err(err)
}

#[tauri::command]
pub fn extensions_set(input: super::extensions::SetInput) -> CmdResult<()> {
  super::extensions::set(input).map_err(err)
}

#[tauri::command]
pub async fn extensions_delete(ids: Vec<String>) -> CmdResult<usize> {
  super::extensions::delete(ids).await.map_err(err)
}

#[tauri::command]
pub fn extensions_assign(input: super::extensions::AssignInput) -> CmdResult<super::BulkResult> {
  super::extensions::assign(input).map_err(err)
}

#[tauri::command]
pub async fn extensions_check_updates(ids: Option<Vec<String>>) -> CmdResult<Vec<Value>> {
  super::extensions::check_updates(ids).await.map_err(err)
}

#[tauri::command]
pub async fn extensions_update(ids: Vec<String>) -> CmdResult<Value> {
  super::extensions::update(ids).await.map_err(err)
}
