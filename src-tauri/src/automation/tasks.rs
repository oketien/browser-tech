//! Scheduled tasks (79, 81): a recipe run with its profiles and values, or an
//! AI agent with its instructions, started by the clock (every so often,
//! daily, once, a cron line) or each time the app starts. A task can post a
//! notice when it ends (Slack, Discord, Telegram, a webhook).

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

use super::agent::{self, AgentTask, Chat, Notify, Report};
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
  /// An agent task: what the agent said at the end.
  pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Task {
  pub id: String,
  pub name: String,
  pub enabled: bool,
  /// What it does: "recipe" (run) or "agent" (agent).
  pub kind: String,
  pub run: RunRequest,
  pub agent: AgentTask,
  /// Where to say that it ended.
  pub notify: Notify,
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
      agent: AgentTask::default(),
      notify: Notify::default(),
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

/// Kept sealed in the file (see vault.rs): a Telegram bot's token, and the
/// webhook address, whose path is the Slack or Discord secret. A backup opens
/// them (profiles/archive.rs).
pub(crate) const SECRET_FIELDS: &[&str] = &["tasks.*.notify.token", "tasks.*.notify.url"];

fn save(t: &Tasks) -> Result<()> {
  paths::write_atomic(&file(), &crate::vault::to_vec_sealed(t, SECRET_FIELDS)?)?;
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
  if t.kind != "recipe" && t.kind != "agent" {
    return Err(coded("bad_request", format!("unknown task kind \"{}\"", t.kind)));
  }
  t.notify.clean()?;
  t.schedule.clean(KINDS);
  if t.schedule.kind == "cron" {
    Cron::parse(&t.schedule.cron).map_err(|e| coded("bad_request", format!("the cron line is not valid: {e}")))?;
  }
  if t.schedule.kind == "once" && t.schedule.once_at.is_none() {
    return Err(coded("bad_request", "pick when the task runs"));
  }
  if t.kind == "agent" {
    t.agent.prompt = t.agent.prompt.trim().to_string();
    if t.agent.prompt.is_empty() {
      return Err(coded("bad_request", "write what the agent should do"));
    }
    t.run = RunRequest::default();
    return Ok(t);
  }
  t.agent = AgentTask::default();
  super::recipes::find(&t.run.recipe_id)?;
  if t.run.profile_ids.is_empty() && t.run.group_ids.is_empty() && t.run.tags.is_empty() {
    return Err(coded("bad_request", "pick at least one profile, group or tag"));
  }
  t.run.concurrency = t.run.concurrency.clamp(1, 50);
  t.run.retries = t.run.retries.min(10);
  Ok(t)
}

/* ------------------------------------------------------------ clock */

/// Reads the tasks again after a backup was restored into the file. A time
/// missed meanwhile moves on to the next one: a restore starts no run.
pub(crate) fn reload() {
  let read = std::fs::read(file()).map_err(anyhow::Error::from).and_then(|b| crate::vault::from_slice_sealed::<Tasks>(&b, SECRET_FIELDS));
  match read {
    Ok((mut t, _)) => {
      let now = Utc::now();
      for task in t.tasks.iter_mut().filter(|t| t.enabled) {
        if task.next_run_at.is_none_or(|n| n <= now) {
          task.next_run_at = next_run(&task.schedule, now);
        }
      }
      let _ = save(&t);
      *TASKS.lock() = t;
    }
    Err(e) => tracing::warn!("automation-tasks.json is unreadable: {e}"),
  }
  emit();
}

pub fn init() {
  if let Ok(bytes) = std::fs::read(file()) {
    // Secrets written plain before the vault are sealed by the save below.
    match crate::vault::from_slice_sealed::<Tasks>(&bytes, SECRET_FIELDS) {
      Ok((t, _)) => *TASKS.lock() = t,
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
  TASKS.lock().tasks.iter().filter(|t| t.kind == "recipe" && t.run.recipe_id == recipe_id).map(|t| t.name.clone()).collect()
}

/// Turns off the tasks of a deleted recipe: left on, each would fail at
/// every tick with only a line in the log. Returns their names.
pub fn recipe_deleted(recipe_id: &str) -> Vec<String> {
  let mut names = Vec::new();
  {
    let mut all = TASKS.lock();
    for t in all.tasks.iter_mut().filter(|t| t.kind == "recipe" && t.run.recipe_id == recipe_id && t.enabled) {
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

/// What a task does: "recipe" or "agent"; None when there is no such task.
pub fn kind_of(id: &str) -> Option<String> {
  TASKS.lock().tasks.iter().find(|t| t.id == id).map(|t| t.kind.clone())
}

/// Runs a task now; returns the run's id (an agent task: its chat's id).
pub fn start(id: &str, source: &str) -> Result<String> {
  if let Some(run) = RUNNING.lock().get(id) {
    return Err(coded("busy", format!("the task is already running (run {run})")));
  }
  let task = TASKS.lock().tasks.iter().find(|t| t.id == id).cloned().ok_or_else(|| coded("not_found", "no such task"))?;
  let run_id = if task.kind == "agent" {
    agent::run_task(&task.id, &task.name, &task.agent)?
  } else {
    let mut req = task.run.clone();
    req.source = source.to_string();
    req.task_id = Some(task.id.clone());
    req.task_name = task.name.clone();
    runs::start(req)?
  };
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
  let is_agent = TASKS.lock().tasks.iter().any(|t| t.id == id && t.kind == "agent");
  if is_agent {
    tauri::async_runtime::spawn(async move {
      if let Err(e) = agent::stop(&run).await {
        tracing::warn!("could not stop the agent: {e:#}");
      }
    });
    return Ok(());
  }
  runs::cancel(&run)
}

/// Notices are written in the app's language.
fn english() -> bool {
  crate::settings::get().language == "en"
}

fn notice_of(task_id: &str) -> Option<(String, Notify)> {
  TASKS.lock().tasks.iter().find(|t| t.id == task_id).map(|t| (t.name.clone(), t.notify.clone()))
}

/// A task's run ended: note how it went, and say so where the task wants.
pub fn finished(run: &Run) {
  let Some(task_id) = run.task_id.as_deref() else { return };
  RUNNING.lock().remove(task_id);
  set_last(task_id, Summary { run_id: run.id.clone(), state: run.state.clone(), ok: run.ok, failed: run.failed, rows: run.rows, finished_at: run.finished_at, text: String::new() });
  if let Some((name, n)) = notice_of(task_id) {
    let ok = run.failed == 0 && run.state == "done";
    let summary = if english() {
      format!("{} · {} ok, {} failed, {} rows of data", run.state, run.ok, run.failed, run.rows)
    } else {
      format!("{} · {} thành công, {} lỗi, {} dòng dữ liệu", run.state, run.ok, run.failed, run.rows)
    };
    let errors: Vec<String> = run.profiles.iter().filter_map(|p| p.error.as_ref().map(|e| format!("{}: {e}", p.profile_name))).take(5).collect();
    agent::notify(&n, Report { task: name, kind: "recipe".into(), ok, state: run.state.clone(), summary, text: errors.join("\n"), run_id: run.id.clone() });
  }
}

/// An agent task's chat ended.
pub fn agent_finished(task_id: &str, chat: &Chat, stop: &str) {
  RUNNING.lock().remove(task_id);
  let state = if stop == "done" { "done".to_string() } else { stop.to_string() };
  set_last(task_id, Summary { run_id: chat.id.clone(), state: state.clone(), finished_at: Some(Utc::now()), text: chat.result.chars().take(2000).collect(), ..Default::default() });
  if let Some((name, n)) = notice_of(task_id) {
    let ok = stop == "done";
    let en = english();
    let summary = match (stop, en) {
      ("done", false) => "trợ lý AI đã xong".to_string(),
      ("done", true) => "the AI agent is done".to_string(),
      ("cancelled", false) => "đã dừng".to_string(),
      ("cancelled", true) => "stopped".to_string(),
      ("max_steps", false) => "dừng vì chạm giới hạn số bước".to_string(),
      ("max_steps", true) => "stopped at the step limit".to_string(),
      ("refusal", false) => "mô hình từ chối yêu cầu".to_string(),
      ("refusal", true) => "the model declined".to_string(),
      (_, false) => format!("lỗi: {}", chat.error.clone().unwrap_or_default()),
      (_, true) => format!("error: {}", chat.error.clone().unwrap_or_default()),
    };
    agent::notify(&n, Report { task: name, kind: "agent".into(), ok, state, summary, text: chat.result.clone(), run_id: chat.id.clone() });
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn notice_secrets_are_sealed_in_the_file() {
    crate::vault::init_for_tests();
    let mut telegram = Task { id: "t1".into(), name: "Prices".into(), kind: "agent".into(), ..Default::default() };
    telegram.notify = Notify { kind: "telegram".into(), token: "123456:AAE-bot-token".into(), chat_id: "42".into(), ..Default::default() };
    let mut slack = Task { id: "t2".into(), name: "Login".into(), ..Default::default() };
    slack.notify = Notify { kind: "slack".into(), url: "https://hooks.slack.com/services/T0/B0/s3cr3t".into(), ..Default::default() };
    let tasks = Tasks { tasks: vec![telegram, slack] };
    let bytes = crate::vault::to_vec_sealed(&tasks, SECRET_FIELDS).unwrap();
    let text = String::from_utf8(bytes.clone()).unwrap();
    assert!(!text.contains("AAE-bot-token") && !text.contains("s3cr3t"), "{text}");
    assert!(text.contains("\"Prices\"") && text.contains("\"42\""), "names and chat ids stay readable: {text}");
    let (back, found) = crate::vault::from_slice_sealed::<Tasks>(&bytes, SECRET_FIELDS).unwrap();
    assert_eq!(found.plain, 0);
    assert_eq!(back.tasks[0].notify, tasks.tasks[0].notify);
    assert_eq!(back.tasks[1].notify, tasks.tasks[1].notify);
    // A file from before: read as it is, its secrets counted as plain (sealed by the next save).
    let old = serde_json::to_vec(&tasks).unwrap();
    let (back, found) = crate::vault::from_slice_sealed::<Tasks>(&old, SECRET_FIELDS).unwrap();
    assert_eq!((back.tasks[0].notify.token.as_str(), found.plain), ("123456:AAE-bot-token", 2));
  }
}
