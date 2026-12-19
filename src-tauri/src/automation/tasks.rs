//! Scheduled tasks (79): a recipe run, with its profiles and values, started
//! by the clock (every so often, daily, once, a cron line) or each time the
//! app starts.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Emitter;

use super::runs::{self, Run, RunRequest};
use super::schedule::{next_run, Cron, Schedule};
use crate::paths;
use crate::profiles::launcher;
use crate::profiles::{app, coded, new_id};

pub const TASKS_EVENT: &str = "tasks://changed";
const TICK: Duration = Duration::from_secs(20);
const KINDS: &[&str] = &["manual", "interval", "daily", "once", "cron", "startup"];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Summary {
  pub run_id: String,
  pub state: String,
  pub ok: u32,
  pub failed: u32,
  pub rows: u32,
  pub finished_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Task {
  pub id: String,
  pub name: String,
  pub enabled: bool,
  /// What it does: "recipe" for now.
  pub kind: String,
  pub run: RunRequest,
  pub schedule: Schedule,
  /// A time missed while the app was closed runs once when it opens.
  pub catch_up: bool,
  pub last_run_at: Option<DateTime<Utc>>,
  pub next_run_at: Option<DateTime<Utc>>,
  pub last: Option<Summary>,
  pub created_at: Option<DateTime<Utc>>,
}

impl Default for Task {
  fn default() -> Self {
    Self {
      id: String::new(),
      name: String::new(),
      enabled: true,
      kind: "recipe".into(),
      run: RunRequest::default(),
      schedule: Schedule::default(),
      catch_up: false,
      last_run_at: None,
      next_run_at: None,
      last: None,
      created_at: None,
    }
  }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Tasks {
  tasks: Vec<Task>,
}

static TASKS: Lazy<Mutex<Tasks>> = Lazy::new(|| Mutex::new(Tasks::default()));
/// Task id → the run it has going.
static RUNNING: Lazy<Mutex<HashMap<String, String>>> = Lazy::new(|| Mutex::new(HashMap::new()));

fn file() -> PathBuf {
  paths::get().root.join("automation-tasks.json")
}

fn save(t: &Tasks) -> Result<()> {
  paths::write_atomic(&file(), &serde_json::to_vec_pretty(t)?)?;
  Ok(())
}

fn emit() {
  if let Some(app) = app() {
    let _ = app.emit(TASKS_EVENT, json!({}));
  }
}

fn clean(mut t: Task) -> Result<Task> {
  t.name = t.name.trim().chars().take(100).collect();
  if t.name.is_empty() {
    return Err(coded("bad_request", "give the task a name"));
  }
  if t.kind != "recipe" {
    return Err(coded("bad_request", format!("unknown task kind \"{}\"", t.kind)));
  }
  t.schedule.clean(KINDS);
  if t.schedule.kind == "cron" {
    Cron::parse(&t.schedule.cron).map_err(|e| coded("bad_request", format!("the cron line is not valid: {e}")))?;
  }
  if t.schedule.kind == "once" && t.schedule.once_at.is_none() {
    return Err(coded("bad_request", "pick when the task runs"));
  }
  super::recipes::find(&t.run.recipe_id)?;
  if t.run.profile_ids.is_empty() && t.run.group_ids.is_empty() && t.run.tags.is_empty() {
    return Err(coded("bad_request", "pick at least one profile, group or tag"));
  }
  t.run.concurrency = t.run.concurrency.clamp(1, 50);
  t.run.retries = t.run.retries.min(10);
  Ok(t)
}

/* ------------------------------------------------------------ clock */

pub fn init() {
  if let Ok(bytes) = std::fs::read(file()) {
    match serde_json::from_slice::<Tasks>(&bytes) {
      Ok(t) => *TASKS.lock() = t,
      Err(e) => tracing::warn!("automation-tasks.json is unreadable: {e}"),
    }
  }
  // Times missed while the app was closed: run once now (catch up) or skip to the next.
  let now = Utc::now();
  let mut due_now = Vec::new();
  {
    let mut all = TASKS.lock();
    for t in all.tasks.iter_mut().filter(|t| t.enabled) {
      let missed = t.next_run_at.is_some_and(|n| n <= now);
      if t.schedule.kind == "startup" || (missed && t.catch_up) {
        due_now.push(t.id.clone());
      }
      if missed || t.next_run_at.is_none() {
        t.next_run_at = next_run(&t.schedule, now);
      }
    }
    let _ = save(&all);
  }
  tauri::async_runtime::spawn(async move {
    // Give the engine a moment to come up before the first runs.
    tokio::time::sleep(Duration::from_secs(15)).await;
    for id in due_now {
      if let Err(e) = start(&id, "startup") {
        tracing::warn!(task = id, "task at startup: {e:#}");
      }
    }
    loop {
      tokio::time::sleep(TICK).await;
      if launcher::is_shutting_down() {
        break;
      }
      let now = Utc::now();
      let due: Vec<String> = TASKS
        .lock()
        .tasks
        .iter()
        .filter(|t| t.enabled && t.next_run_at.is_some_and(|n| n <= now))
        .map(|t| t.id.clone())
        .collect();
      for id in due {
        if RUNNING.lock().contains_key(&id) {
          // Still on the last run: this time is skipped, not stacked.
          tracing::info!(task = id, "scheduled time skipped: the last run is still going");
          bump(&id);
          continue;
        }
        tracing::info!(task = id, "scheduled task: run");
        if let Err(e) = start(&id, "schedule") {
          tracing::warn!(task = id, "scheduled task did not start: {e:#}");
          bump(&id);
          set_last(&id, Summary { state: format!("error: {e:#}"), finished_at: Some(Utc::now()), ..Default::default() });
        }
      }
    }
  });
}

fn bump(id: &str) {
  let mut all = TASKS.lock();
  if let Some(t) = all.tasks.iter_mut().find(|t| t.id == id) {
    t.next_run_at = if t.enabled { next_run(&t.schedule, Utc::now()) } else { None };
    let _ = save(&all);
  }
  drop(all);
  emit();
}

fn set_last(id: &str, s: Summary) {
  let mut all = TASKS.lock();
  if let Some(t) = all.tasks.iter_mut().find(|t| t.id == id) {
    t.last = Some(s);
    let _ = save(&all);
  }
  drop(all);
  emit();
}

/* ------------------------------------------------------------ API */

pub fn list() -> Value {
  let running = RUNNING.lock().clone();
  let tasks: Vec<Value> = TASKS
    .lock()
    .tasks
    .iter()
    .map(|t| {
      let mut v = serde_json::to_value(t).unwrap_or_default();
      if let Some(run) = running.get(&t.id) {
        v["runningRun"] = json!(run);
      }
      v
    })
    .collect();
  json!({ "tasks": tasks })
}

pub fn save_task(task: Task) -> Result<Task> {
  let mut t = clean(task)?;
  {
    let mut all = TASKS.lock();
    let now = Utc::now();
    if t.id.is_empty() {
      t.id = new_id();
      t.created_at = Some(now);
    } else if let Some(old) = all.tasks.iter().find(|x| x.id == t.id) {
      t.created_at = old.created_at;
      t.last_run_at = old.last_run_at;
      t.last = old.last.clone();
    }
    t.next_run_at = if t.enabled { next_run(&t.schedule, now) } else { None };
    match all.tasks.iter_mut().find(|x| x.id == t.id) {
      Some(slot) => *slot = t.clone(),
      None => all.tasks.push(t.clone()),
    }
    save(&all)?;
  }
  emit();
  Ok(t)
}

pub fn delete(id: &str) -> Result<()> {
  {
    let mut all = TASKS.lock();
    all.tasks.retain(|t| t.id != id);
    save(&all)?;
  }
  emit();
  Ok(())
}

pub fn set_enabled(id: &str, enabled: bool) -> Result<()> {
  {
    let mut all = TASKS.lock();
    let t = all.tasks.iter_mut().find(|t| t.id == id).ok_or_else(|| coded("not_found", "no such task"))?;
    t.enabled = enabled;
    t.next_run_at = if enabled { next_run(&t.schedule, Utc::now()) } else { None };
    save(&all)?;
  }
  emit();
  Ok(())
}

/// Tasks that use a recipe, so deleting it can say what stops working.
pub fn using_recipe(recipe_id: &str) -> Vec<String> {
  TASKS.lock().tasks.iter().filter(|t| t.run.recipe_id == recipe_id).map(|t| t.name.clone()).collect()
}

/// Turns off the tasks of a deleted recipe: left on, each would fail at
/// every tick with only a line in the log. Returns their names.
pub fn recipe_deleted(recipe_id: &str) -> Vec<String> {
  let mut names = Vec::new();
  {
    let mut all = TASKS.lock();
    for t in all.tasks.iter_mut().filter(|t| t.run.recipe_id == recipe_id && t.enabled) {
      t.enabled = false;
      t.next_run_at = None;
      names.push(t.name.clone());
    }
    if names.is_empty() {
      return names;
    }
    if let Err(e) = save(&all) {
      tracing::warn!("could not save tasks: {e:#}");
    }
  }
  emit();
  names
}

/// Runs a task now; returns the run's id.
pub fn start(id: &str, source: &str) -> Result<String> {
  if let Some(run) = RUNNING.lock().get(id) {
    return Err(coded("busy", format!("the task is already running (run {run})")));
  }
  let task = TASKS.lock().tasks.iter().find(|t| t.id == id).cloned().ok_or_else(|| coded("not_found", "no such task"))?;
  let mut req = task.run.clone();
  req.source = source.to_string();
  req.task_id = Some(task.id.clone());
  req.task_name = task.name.clone();
  let run_id = runs::start(req)?;
  RUNNING.lock().insert(task.id.clone(), run_id.clone());
  {
    let mut all = TASKS.lock();
    if let Some(t) = all.tasks.iter_mut().find(|t| t.id == id) {
      let now = Utc::now();
      t.last_run_at = Some(now);
      // A "once" task is done once it ran.
      if t.schedule.kind == "once" {
        t.enabled = false;
      }
      t.next_run_at = if t.enabled { next_run(&t.schedule, now) } else { None };
      let _ = save(&all);
    }
  }
  emit();
  Ok(run_id)
}

pub fn stop(id: &str) -> Result<()> {
  let run = RUNNING.lock().get(id).cloned().ok_or_else(|| coded("not_found", "the task is not running"))?;
  runs::cancel(&run)
}

/// A task's run ended: note how it went.
pub fn finished(run: &Run) {
  let Some(task_id) = run.task_id.as_deref() else { return };
  RUNNING.lock().remove(task_id);
  set_last(task_id, Summary { run_id: run.id.clone(), state: run.state.clone(), ok: run.ok, failed: run.failed, rows: run.rows, finished_at: run.finished_at });
}
