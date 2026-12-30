//! Playing a recipe in many profiles at once: opening each profile, giving
//! the engine the steps with the profile's values filled in, saving what it
//! read into tables, closing what it opened, and keeping a log of runs.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::Emitter;

use super::recipes::{self, Recipe};
use super::tables;
use crate::profiles::launcher::{self, run_info};
use crate::profiles::{app, coded, get as get_profile, is_sealed, log_history, new_id, secure, Profile, STORE};
use crate::{engine, paths};

pub const RUNS_EVENT: &str = "runs://changed";
const HISTORY_MAX: usize = 300;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunRequest {
  pub recipe_id: String,
  pub profile_ids: Vec<String>,
  /// Every profile of these groups, as they are when the run starts.
  pub group_ids: Vec<String>,
  /// Every profile with one of these tags.
  pub tags: Vec<String>,
  /// Values for the recipe's variables; they win over its defaults.
  pub vars: Map<String, Value>,
  /// A table (id or name) whose rows give values too: see `data_mode`.
  pub data_table: String,
  /// "byProfile": the row whose `profile` column is the profile's name or id;
  /// "inOrder": the first row to the first profile and so on;
  /// "eachRow": every profile goes through every row.
  pub data_mode: String,
  pub concurrency: u32,
  /// Profiles the run opens have no window.
  pub headless: bool,
  /// Leave open the profiles the run opened.
  pub keep_open: bool,
  pub retries: u32,
  /// "new": a tab of its own; "current": the tab in front.
  pub tab: String,
  pub step_delay_min: u32,
  pub step_delay_max: u32,
  pub step_timeout_ms: u32,
  /// Where rows read by steps that name no table go; the recipe's name when empty.
  pub output_table: String,
  /// "manual", "schedule", "startup", "api".
  pub source: String,
  pub task_id: Option<String>,
  pub task_name: String,
}

impl Default for RunRequest {
  fn default() -> Self {
    Self {
      recipe_id: String::new(),
      profile_ids: vec![],
      group_ids: vec![],
      tags: vec![],
      vars: Map::new(),
      data_table: String::new(),
      data_mode: "byProfile".into(),
      concurrency: 1,
      headless: false,
      keep_open: false,
      retries: 0,
      tab: "new".into(),
      step_delay_min: 300,
      step_delay_max: 900,
      step_timeout_ms: 30_000,
      output_table: String::new(),
      source: "manual".into(),
      task_id: None,
      task_name: String::new(),
    }
  }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileRun {
  pub profile_id: String,
  pub profile_name: String,
  /// waiting, opening, running, closing, done
  pub state: String,
  pub ok: Option<bool>,
  pub error: Option<String>,
  /// 0-based, in the recipe.
  pub failed_step: Option<u32>,
  /// The step a stopIf ended the recipe at.
  pub stopped_at: Option<u32>,
  /// Data rows this profile went through (eachRow), or 1.
  pub passes: u32,
  pub attempts: u32,
  pub rows: u32,
  pub steps: Vec<Value>,
  pub screenshots: Vec<String>,
  pub url: String,
  pub cancelled: bool,
  pub started_at: Option<DateTime<Utc>>,
  pub finished_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Run {
  pub id: String,
  pub recipe_id: String,
  pub recipe_name: String,
  pub source: String,
  pub task_id: Option<String>,
  pub task_name: String,
  /// running, done, cancelled
  pub state: String,
  pub profiles: Vec<ProfileRun>,
  pub ok: u32,
  pub failed: u32,
  pub rows: u32,
  pub tables: Vec<String>,
  pub started_at: Option<DateTime<Utc>>,
  pub finished_at: Option<DateTime<Utc>>,
}

struct Active {
  cancelled: AtomicBool,
  run: Mutex<Run>,
}

static ACTIVE: Lazy<Mutex<HashMap<String, Arc<Active>>>> = Lazy::new(|| Mutex::new(HashMap::new()));
/// Profiles a recipe is running in now.
static BUSY: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));
static LOG_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

fn log_file() -> PathBuf {
  paths::get().root.join("recipe-runs.jsonl")
}

fn shots_dir(run: &str, profile: &str) -> PathBuf {
  paths::get().root.join("runs").join(run).join(profile)
}

fn emit(id: &str) {
  if let Some(app) = app() {
    let _ = app.emit(RUNS_EVENT, json!({ "id": id }));
  }
}

pub fn is_busy(profile_id: &str) -> bool {
  BUSY.lock().contains(profile_id)
}

/* ------------------------------------------------------------ who */

/// The profiles a request covers now: named, in its groups or with its tags; not in the trash.
pub fn targets(profile_ids: &[String], group_ids: &[String], tags: &[String]) -> Vec<Profile> {
  let store = STORE.read();
  let groups: HashSet<&String> = group_ids.iter().collect();
  let tags: HashSet<String> = tags.iter().map(|t| t.to_lowercase()).collect();
  let mut out: Vec<Profile> = Vec::new();
  let mut seen = HashSet::new();
  // Named profiles first, in the order given; then the rest by name.
  for id in profile_ids {
    if let Some(p) = store.profiles.get(id).filter(|p| p.deleted_at.is_none()) {
      if seen.insert(p.id.clone()) {
        out.push(p.clone());
      }
    }
  }
  let mut rest: Vec<Profile> = store
    .profiles
    .values()
    .filter(|p| p.deleted_at.is_none() && !seen.contains(&p.id))
    .filter(|p| p.group_id.as_ref().is_some_and(|g| groups.contains(g)) || p.tags.iter().any(|t| tags.contains(&t.to_lowercase())))
    .cloned()
    .collect();
  rest.sort_by_key(|p| p.name.to_lowercase());
  out.extend(rest);
  out
}

/// Which data rows each profile gets.
fn assign(mode: &str, profiles: &[Profile], rows: &[tables::Row]) -> HashMap<String, Vec<tables::Row>> {
  let mut out: HashMap<String, Vec<tables::Row>> = HashMap::new();
  if rows.is_empty() {
    return out;
  }
  match mode {
    "inOrder" => {
      for (p, r) in profiles.iter().zip(rows) {
        out.insert(p.id.clone(), vec![r.clone()]);
      }
    }
    "eachRow" => {
      for p in profiles {
        out.insert(p.id.clone(), rows.to_vec());
      }
    }
    _ => {
      let key = |r: &tables::Row| {
        ["profile", "Profile", "profile_id", "profileId", "hồ sơ"].iter().find_map(|k| r.get(*k).and_then(Value::as_str).map(|s| s.trim().to_lowercase()))
      };
      for p in profiles {
        let (id, name) = (p.id.to_lowercase(), p.name.to_lowercase());
        if let Some(r) = rows.iter().find(|r| key(r).is_some_and(|k| k == id || k == name)) {
          out.insert(p.id.clone(), vec![r.clone()]);
        }
      }
    }
  }
  out
}

/// The profile's own values, as `{{profile.…}}`.
fn profile_vars(p: &Profile) -> Map<String, Value> {
  let store = STORE.read();
  let group = p.group_id.as_ref().and_then(|g| store.library.groups.iter().find(|x| &x.id == g)).map(|g| g.name.clone()).unwrap_or_default();
  let mut m = Map::new();
  m.insert("profile.id".into(), json!(p.id));
  m.insert("profile.name".into(), json!(p.name));
  m.insert("profile.notes".into(), json!(p.notes));
  m.insert("profile.group".into(), json!(group));
  m.insert("profile.tags".into(), json!(p.tags.join(", ")));
  m.insert("profile.engine".into(), json!(p.engine));
  m.insert("profile.os".into(), json!(p.os));
  m
}

/// The profile's 2FA codes for the next hour, window by window: the engine
/// gets codes, never the secrets.
fn totp_windows(p: &Profile) -> Vec<Value> {
  let now = Utc::now().timestamp().max(0) as u64;
  let mut out = Vec::new();
  for t in &p.totp {
    let period = u64::from(t.period.max(1));
    let first = now - now % period;
    let mut from = first;
    while from < now + 3600 && out.len() < 2000 {
      if let Ok((code, _)) = secure::totp_code(&t.secret, &t.algorithm, t.digits, t.period, from) {
        let label = if t.label.is_empty() { t.issuer.clone() } else { t.label.clone() };
        out.push(json!({ "label": label, "code": code, "from": from, "to": from + period }));
      }
      from += period;
    }
  }
  out
}

/// How long one pass may take: every step its timeout (navigation a minute,
/// waits their longest), plus the pauses between steps.
fn budget(recipe: &Recipe, req: &RunRequest) -> Duration {
  let step_ms = u64::from(req.step_timeout_ms.clamp(1000, 600_000));
  let mut ms: u64 = 60_000;
  for s in &recipe.steps {
    let own = s["timeoutMs"].as_u64().unwrap_or(step_ms);
    ms += match s["action"].as_str().unwrap_or_default() {
      "wait" => s["maxMs"].as_u64().unwrap_or(0).max(s["ms"].as_u64().unwrap_or(1000)),
      "navigate" | "newTab" => own.max(60_000),
      "type" => own + s["value"].as_str().map_or(0, |v| v.chars().count() as u64 * 2000),
      _ => own,
    };
    ms += u64::from(req.step_delay_max);
  }
  Duration::from_millis(ms.min(24 * 3600 * 1000))
}

/* ------------------------------------------------------------ run */

/// Starts a run in the background and returns its id.
pub fn start(req: RunRequest) -> Result<String> {
  let recipe = recipes::find(&req.recipe_id)?;
  recipes::check_open(&recipe)?;
  if recipe.steps.is_empty() {
    return Err(coded("bad_request", "the recipe has no steps"));
  }
  let list = targets(&req.profile_ids, &req.group_ids, &req.tags);
  if list.is_empty() {
    return Err(coded("bad_request", "pick at least one profile"));
  }
  if list.len() > 1 && req.tab == "current" && req.concurrency > 1 {
    tracing::debug!("several profiles, each in its own front tab");
  }
  let rows = if req.data_table.trim().is_empty() { vec![] } else { tables::all_rows(&req.data_table)? };
  let assigned = assign(&req.data_mode, &list, &rows);
  if !req.data_table.trim().is_empty() && assigned.is_empty() {
    return Err(coded(
      "bad_request",
      if req.data_mode == "byProfile" { "no row of the table names one of these profiles in a \"profile\" column" } else { "the table has no rows" },
    ));
  }
  let id = new_id();
  let run = Run {
    id: id.clone(),
    recipe_id: recipe.id.clone(),
    recipe_name: recipe.name.clone(),
    source: req.source.clone(),
    task_id: req.task_id.clone(),
    task_name: req.task_name.clone(),
    state: "running".into(),
    profiles: list.iter().map(|p| ProfileRun { profile_id: p.id.clone(), profile_name: p.name.clone(), state: "waiting".into(), ..Default::default() }).collect(),
    started_at: Some(Utc::now()),
    ..Default::default()
  };
  let active = Arc::new(Active { cancelled: AtomicBool::new(false), run: Mutex::new(run) });
  ACTIVE.lock().insert(id.clone(), active.clone());
  recipes::touch_run(&recipe.id);
  emit(&id);
  let run_id = id.clone();
  tauri::async_runtime::spawn(async move {
    let sem = Arc::new(tokio::sync::Semaphore::new(req.concurrency.clamp(1, 50) as usize));
    let req = Arc::new(req);
    let recipe = Arc::new(recipe);
    let mut handles = Vec::new();
    for p in list {
      let (sem, active, req, recipe) = (sem.clone(), active.clone(), req.clone(), recipe.clone());
      let rows = assigned.get(&p.id).cloned();
      let run_id = run_id.clone();
      handles.push(tauri::async_runtime::spawn(async move {
        let _permit = sem.acquire_owned().await.ok();
        run_one(&run_id, &recipe, &req, &p, rows, &active).await;
      }));
    }
    for h in handles {
      let _ = h.await;
    }
    let done = {
      let mut r = active.run.lock();
      r.state = if active.cancelled.load(Ordering::SeqCst) { "cancelled".into() } else { "done".into() };
      r.finished_at = Some(Utc::now());
      r.ok = r.profiles.iter().filter(|p| p.ok == Some(true)).count() as u32;
      r.failed = r.profiles.iter().filter(|p| p.ok == Some(false) && !p.cancelled).count() as u32;
      r.clone()
    };
    append_log(&done);
    ACTIVE.lock().remove(&run_id);
    emit(&run_id);
    super::on_run_finished(&done);
  });
  Ok(id)
}

fn update(active: &Active, profile: &str, f: impl FnOnce(&mut ProfileRun)) {
  let id = {
    let mut r = active.run.lock();
    if let Some(p) = r.profiles.iter_mut().find(|p| p.profile_id == profile) {
      f(p);
    }
    r.id.clone()
  };
  emit(&id);
}

async fn run_one(run_id: &str, recipe: &Recipe, req: &RunRequest, p: &Profile, rows: Option<Vec<tables::Row>>, active: &Arc<Active>) {
  let cancelled = || active.cancelled.load(Ordering::SeqCst);
  let finish = |err: Option<String>, was_cancelled: bool| {
    update(active, &p.id, |x| {
      x.state = "done".into();
      x.ok = if was_cancelled { None } else { Some(err.is_none()) };
      x.error = err;
      x.cancelled = was_cancelled;
      x.finished_at = Some(Utc::now());
    });
  };
  update(active, &p.id, |x| x.started_at = Some(Utc::now()));
  if cancelled() {
    return finish(None, true);
  }
  // A data table given, and no row for this profile: nothing to fill in.
  if !req.data_table.trim().is_empty() && rows.is_none() {
    return finish(Some("[no_data] no row of the table is for this profile".into()), false);
  }
  // Secrets live in the profile file; a fresh copy has the latest codes.
  let p = match get_profile(&p.id) {
    Ok(p) => p,
    Err(e) => return finish(Some(format!("{e:#}")), false),
  };
  if is_sealed(&p) {
    return finish(Some("[locked] the profile is locked".into()), false);
  }
  if recipes::recording_profiles().contains(&p.id) {
    return finish(Some("[busy] the profile is recording".into()), false);
  }
  if !BUSY.lock().insert(p.id.clone()) {
    return finish(Some("[busy] another recipe is running in this profile".into()), false);
  }
  struct Release(String);
  impl Drop for Release {
    fn drop(&mut self) {
      BUSY.lock().remove(&self.0);
    }
  }
  let _release = Release(p.id.clone());

  let opened_here = match run_info(&p.id) {
    Some(r) if r.state == "running" => false,
    Some(_) => return finish(Some("[busy] the profile is starting or closing".into()), false),
    None => {
      update(active, &p.id, |x| x.state = "opening".into());
      if let Err(err) = launcher::launch_with(&p.id, req.headless).await {
        return finish(Some(format!("{err:#}")), false);
      }
      true
    }
  };

  update(active, &p.id, |x| x.state = "running".into());
  let mut base: Map<String, Value> = recipe.variables.iter().map(|v| (v.name.clone(), Value::String(v.value.clone()))).collect();
  for (k, v) in &req.vars {
    base.insert(k.clone(), v.clone());
  }
  base.extend(profile_vars(&p));
  base.insert("run.id".into(), json!(run_id));
  let passes = rows.unwrap_or_else(|| vec![Map::new()]);
  let output = if req.output_table.trim().is_empty() { recipe.name.clone() } else { req.output_table.trim().to_string() };
  let shots = shots_dir(run_id, &p.id);
  let mut error: Option<String> = None;
  let mut was_cancelled = false;
  for (n, row) in passes.iter().enumerate() {
    if cancelled() {
      was_cancelled = true;
      break;
    }
    let mut vars = base.clone();
    for (k, v) in row {
      vars.insert(k.clone(), v.clone());
    }
    vars.insert("row.index".into(), json!((n + 1).to_string()));
    let mut attempt = 0;
    loop {
      attempt += 1;
      update(active, &p.id, |x| {
        x.attempts += 1;
        x.passes = n as u32 + 1;
      });
      let job = format!("run:{run_id}:{}", p.id);
      let params = json!({
        "id": p.id,
        "jobId": job,
        "steps": recipe.steps,
        "vars": vars,
        "totp": totp_windows(&p),
        "shotsDir": shots.to_string_lossy(),
        "tab": req.tab,
        "keepTabs": req.keep_open,
        "stepDelayMin": req.step_delay_min,
        "stepDelayMax": req.step_delay_max.max(req.step_delay_min),
        "timeoutMs": req.step_timeout_ms,
      });
      match engine::get().call_coded("recipe.run", params, budget(recipe, req)).await {
        Ok(r) => {
          // What the steps read, into tables: the named ones, or the run's own.
          let mut by_table: HashMap<String, Vec<tables::Row>> = HashMap::new();
          for item in r["rows"].as_array().cloned().unwrap_or_default() {
            let name = item["table"].as_str().filter(|t| !t.trim().is_empty()).map(str::to_string).unwrap_or_else(|| output.clone());
            let mut row: tables::Row = item["row"].as_object().cloned().unwrap_or_default();
            row.insert("_profile".into(), json!(p.name));
            row.insert("_time".into(), json!(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)));
            row.insert("_run".into(), json!(run_id));
            by_table.entry(name).or_default().push(row);
          }
          let mut saved = 0u32;
          let mut names = Vec::new();
          for (name, rows) in by_table {
            let count = rows.len() as u32;
            match tables::append(&name, rows) {
              Ok(t) => {
                saved += count;
                names.push(t.name);
              }
              Err(e) => tracing::warn!(table = name, "rows not saved: {e:#}"),
            }
          }
          {
            let mut run = active.run.lock();
            run.rows += saved;
            for n in names {
              if !run.tables.contains(&n) {
                run.tables.push(n);
              }
            }
          }
          let ok = r["ok"].as_bool().unwrap_or(false);
          let c = r["cancelled"].as_bool().unwrap_or(false);
          update(active, &p.id, |x| {
            x.rows += saved;
            x.steps = r["steps"].as_array().cloned().unwrap_or_default();
            // A retry writes over the pictures of the try before.
            for shot in r["screenshots"].as_array().into_iter().flatten().filter_map(|s| s.as_str()) {
              if !x.screenshots.iter().any(|have| have == shot) {
                x.screenshots.push(shot.to_string());
              }
            }
            x.failed_step = r["failedStep"].as_u64().map(|v| v as u32);
            x.stopped_at = r["stoppedAt"].as_u64().map(|v| v as u32);
            x.url = r["url"].as_str().unwrap_or_default().to_string();
          });
          if c {
            was_cancelled = true;
            break;
          }
          if ok {
            error = None;
            break;
          }
          let step = r["failedStep"].as_u64().map(|v| v + 1).unwrap_or(0);
          error = Some(format!("[step_failed] step {step}: {}", r["error"].as_str().unwrap_or("failed")));
        }
        Err((code, message)) => error = Some(format!("[{code}] {message}")),
      }
      if attempt > req.retries.min(10) as usize || cancelled() {
        break;
      }
      tokio::time::sleep(Duration::from_secs(3)).await;
    }
    if error.is_some() || was_cancelled {
      break;
    }
  }
  if opened_here && !req.keep_open {
    update(active, &p.id, |x| x.state = "closing".into());
    // "done" means the profile is down: the next run, a start or a delete on
    // it right after must not find it still closing.
    match launcher::close_and_wait(&p.id, 60).await {
      Ok(true) => {}
      Ok(false) => tracing::warn!(profile = p.id, "the profile was still closing a minute after a recipe"),
      Err(err) => tracing::warn!(profile = p.id, "could not close the profile after a recipe: {err:#}"),
    }
  }
  log_history(&p.id, "recipe", json!({ "recipe": recipe.name, "ok": error.is_none() && !was_cancelled, "error": error }));
  finish(error, was_cancelled);
}

pub fn cancel(id: &str) -> Result<()> {
  let a = ACTIVE.lock().get(id).cloned().ok_or_else(|| coded("not_found", "no such run is going on"))?;
  a.cancelled.store(true, Ordering::SeqCst);
  let profiles: Vec<String> = a.run.lock().profiles.iter().filter(|p| p.state == "running").map(|p| p.profile_id.clone()).collect();
  let run = id.to_string();
  tauri::async_runtime::spawn(async move {
    for pid in profiles {
      let _ = engine::get().call("recipe.cancel", json!({ "jobId": format!("run:{run}:{pid}") }), Duration::from_secs(10)).await;
    }
  });
  emit(id);
  Ok(())
}

/* ------------------------------------------------------------ log */

fn append_log(r: &Run) {
  let _g = LOG_LOCK.lock();
  let file = log_file();
  let mut lines: Vec<String> = std::fs::read_to_string(&file).unwrap_or_default().lines().map(str::to_string).collect();
  if let Ok(line) = serde_json::to_string(r) {
    lines.push(line);
  }
  let cut = lines.len().saturating_sub(HISTORY_MAX);
  // Screenshots go with the runs that leave the log.
  for old in &lines[..cut] {
    if let Ok(v) = serde_json::from_str::<Value>(old) {
      if let Some(id) = v["id"].as_str().filter(|s| !s.is_empty() && !s.contains(['/', '\\', '.'])) {
        let _ = std::fs::remove_dir_all(paths::get().root.join("runs").join(id));
      }
    }
  }
  let text = lines[cut..].join("\n") + "\n";
  if let Err(err) = paths::write_atomic(&file, text.as_bytes()) {
    tracing::warn!("recipe run log: {err}");
  }
}

/// Runs going on first, then the log, newest first.
pub fn list(limit: usize, recipe_id: Option<&str>) -> Vec<Run> {
  let mut out: Vec<Run> = ACTIVE.lock().values().map(|a| a.run.lock().clone()).collect();
  out.sort_by_key(|r| std::cmp::Reverse(r.started_at));
  {
    let _g = LOG_LOCK.lock();
    let text = std::fs::read_to_string(log_file()).unwrap_or_default();
    out.extend(text.lines().rev().filter_map(|l| serde_json::from_str::<Run>(l).ok()));
  }
  out.into_iter().filter(|r| recipe_id.is_none_or(|id| r.recipe_id == id)).take(limit.clamp(1, HISTORY_MAX)).collect()
}

pub fn get(id: &str) -> Result<Run> {
  if let Some(a) = ACTIVE.lock().get(id) {
    return Ok(a.run.lock().clone());
  }
  list(HISTORY_MAX, None).into_iter().find(|r| r.id == id).ok_or_else(|| coded("not_found", "no such run"))
}

pub fn clear_log() -> Result<()> {
  let _g = LOG_LOCK.lock();
  let running: HashSet<String> = ACTIVE.lock().keys().cloned().collect();
  if let Ok(entries) = std::fs::read_dir(paths::get().root.join("runs")) {
    for e in entries.flatten() {
      if !running.contains(&e.file_name().to_string_lossy().to_string()) {
        let _ = std::fs::remove_dir_all(e.path());
      }
    }
  }
  match std::fs::remove_file(log_file()) {
    Ok(()) => Ok(()),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
    Err(e) => Err(e.into()),
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn profile(id: &str, name: &str) -> Profile {
    Profile { id: id.into(), name: name.into(), ..Default::default() }
  }

  fn row(pairs: &[(&str, &str)]) -> tables::Row {
    pairs.iter().map(|(k, v)| (k.to_string(), json!(v))).collect()
  }

  #[test]
  fn rows_go_to_profiles() {
    let ps = vec![profile("a1", "Tài khoản A"), profile("b2", "Tài khoản B"), profile("c3", "C")];
    let rows = vec![row(&[("profile", "tài khoản b"), ("email", "b@x")]), row(&[("profile", "a1"), ("email", "a@x")])];
    let by = assign("byProfile", &ps, &rows);
    assert_eq!(by["a1"][0]["email"], "a@x");
    assert_eq!(by["b2"][0]["email"], "b@x");
    assert!(!by.contains_key("c3"));
    let ordered = assign("inOrder", &ps, &rows);
    assert_eq!(ordered["a1"][0]["email"], "b@x");
    assert_eq!(ordered["b2"][0]["email"], "a@x");
    assert!(!ordered.contains_key("c3"));
    let each = assign("eachRow", &ps, &rows);
    assert_eq!(each["c3"].len(), 2);
    assert!(assign("byProfile", &ps, &[]).is_empty());
  }

  #[test]
  fn budgets_cover_waits_and_typing() {
    let r = Recipe {
      steps: vec![json!({ "action": "navigate" }), json!({ "action": "wait", "ms": 1000, "maxMs": 120000 }), json!({ "action": "type", "value": "abc" })],
      ..Default::default()
    };
    let req = RunRequest { step_timeout_ms: 10_000, step_delay_max: 1000, ..Default::default() };
    // 60 s slack + 60 s navigation + 120 s wait + 10 s and 3 letters typing + 3 pauses
    assert_eq!(budget(&r, &req), Duration::from_millis(60_000 + 60_000 + 120_000 + 10_000 + 6_000 + 3_000));
  }
}
