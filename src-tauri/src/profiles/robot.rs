//! The cookie robot (group G): tasks that open profiles on a schedule, let
//! the engine browse a list of sites in them, and close them again, so the
//! profiles build up cookies and history like ones in daily use.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, Datelike, Local, NaiveTime, TimeZone, Utc};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Emitter;

use super::launcher::{self, run_info};
use super::*;
use crate::{engine, paths};

pub const ROBOT_EVENT: &str = "robot://changed";
const TICK: Duration = Duration::from_secs(30);
const LOG_MAX_LINES: usize = 1000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Schedule {
  /// "manual", "interval" (every `every_minutes`) or "daily" (at `at`, on `days`).
  pub kind: String,
  pub every_minutes: u32,
  /// "HH:MM", local time.
  pub at: String,
  /// 0 = Sunday … 6 = Saturday; empty: every day.
  pub days: Vec<u8>,
}

impl Default for Schedule {
  fn default() -> Self {
    Self { kind: "manual".into(), every_minutes: 240, at: "09:00".into(), days: vec![] }
  }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Summary {
  pub started_at: Option<DateTime<Utc>>,
  pub finished_at: Option<DateTime<Utc>>,
  pub profiles: u32,
  pub ok: u32,
  pub failed: u32,
  pub visited: u32,
  pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Task {
  pub id: String,
  pub name: String,
  pub enabled: bool,
  pub profile_ids: Vec<String>,
  /// Every profile of these groups, as they are when the task runs.
  pub group_ids: Vec<String>,
  pub urls: Vec<String>,
  /// Sites per profile per run.
  pub pages: u32,
  pub dwell_min: u32,
  pub dwell_max: u32,
  pub scroll: bool,
  pub click_links: bool,
  /// Profiles the robot opens run without a window.
  pub headless: bool,
  /// Profiles open at the same time.
  pub concurrency: u32,
  pub schedule: Schedule,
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
      profile_ids: vec![],
      group_ids: vec![],
      urls: vec![],
      pages: 5,
      dwell_min: 20,
      dwell_max: 60,
      scroll: true,
      click_links: true,
      headless: true,
      concurrency: 2,
      schedule: Schedule::default(),
      last_run_at: None,
      next_run_at: None,
      last: None,
      created_at: None,
    }
  }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Tasks {
  tasks: Vec<Task>,
}

/// One profile's part of a run, kept in the log.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Entry {
  pub task_id: String,
  pub task_name: String,
  pub profile_id: String,
  pub profile_name: String,
  pub started_at: Option<DateTime<Utc>>,
  pub finished_at: Option<DateTime<Utc>>,
  pub visited: u32,
  pub failed: Vec<Value>,
  pub error: Option<String>,
  pub cancelled: bool,
}

struct Active {
  cancelled: AtomicBool,
  /// Profile id → what it is doing ("waiting", "opening", "browsing", "closing", "done").
  states: Mutex<HashMap<String, String>>,
}

static TASKS: Lazy<Mutex<Tasks>> = Lazy::new(|| Mutex::new(Tasks::default()));
static ACTIVE: Lazy<Mutex<HashMap<String, Arc<Active>>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static LOG_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

fn tasks_file() -> PathBuf {
  paths::get().root.join("robots.json")
}

fn log_file() -> PathBuf {
  paths::get().root.join("robot-log.jsonl")
}

fn save(t: &Tasks) -> Result<()> {
  paths::write_atomic(&tasks_file(), &serde_json::to_vec_pretty(t)?)?;
  Ok(())
}

fn emit() {
  if let Some(app) = app() {
    let _ = app.emit(ROBOT_EVENT, json!({}));
  }
}

/* ------------------------------------------------------------ schedule */

/// When a task runs next after `from`, or None when it runs only by hand.
pub fn next_run(s: &Schedule, from: DateTime<Utc>) -> Option<DateTime<Utc>> {
  match s.kind.as_str() {
    "interval" => Some(from + chrono::Duration::minutes(i64::from(s.every_minutes.clamp(5, 7 * 24 * 60)))),
    "daily" => {
      let at = NaiveTime::parse_from_str(&s.at, "%H:%M").unwrap_or(NaiveTime::from_hms_opt(9, 0, 0)?);
      let local = from.with_timezone(&Local);
      for d in 0..=8 {
        let day = local.date_naive() + chrono::Duration::days(d);
        if !s.days.is_empty() && !s.days.contains(&(day.weekday().num_days_from_sunday() as u8)) {
          continue;
        }
        // A time skipped by a clock change: the next day that has it.
        let Some(t) = Local.from_local_datetime(&day.and_time(at)).earliest() else { continue };
        let t = t.with_timezone(&Utc);
        if t > from {
          return Some(t);
        }
      }
      None
    }
    _ => None,
  }
}

fn clean(mut t: Task) -> Task {
  t.name = t.name.trim().chars().take(100).collect();
  t.urls = t.urls.iter().map(|u| u.trim().to_string()).filter(|u| !u.is_empty()).take(1000).collect();
  t.pages = t.pages.clamp(1, 100);
  t.dwell_min = t.dwell_min.clamp(3, 3600);
  t.dwell_max = t.dwell_max.clamp(t.dwell_min, 3600);
  t.concurrency = t.concurrency.clamp(1, 20);
  t.schedule.every_minutes = t.schedule.every_minutes.clamp(5, 7 * 24 * 60);
  t.schedule.days.retain(|d| *d < 7);
  t.schedule.days.sort();
  t.schedule.days.dedup();
  if !matches!(t.schedule.kind.as_str(), "manual" | "interval" | "daily") {
    t.schedule.kind = "manual".into();
  }
  t
}

/* ------------------------------------------------------------ API */

pub fn init() {
  if let Ok(bytes) = std::fs::read(tasks_file()) {
    match serde_json::from_slice::<Tasks>(&bytes) {
      Ok(t) => *TASKS.lock() = t,
      Err(e) => tracing::warn!("robots.json is unreadable: {e}"),
    }
  }
  tauri::async_runtime::spawn(async {
    loop {
      tokio::time::sleep(TICK).await;
      if launcher::is_shutting_down() {
        break;
      }
      let now = Utc::now();
      let due: Vec<Task> = TASKS
        .lock()
        .tasks
        .iter()
        .filter(|t| t.enabled && t.schedule.kind != "manual" && t.next_run_at.is_some_and(|n| n <= now))
        .filter(|t| !ACTIVE.lock().contains_key(&t.id))
        .cloned()
        .collect();
      for t in due {
        tracing::info!(task = t.id, "cookie robot: scheduled run");
        let _ = start(&t.id);
      }
    }
  });
}

pub fn list() -> Value {
  let active = ACTIVE.lock();
  let tasks: Vec<Value> = TASKS
    .lock()
    .tasks
    .iter()
    .map(|t| {
      let mut v = serde_json::to_value(t).unwrap_or_default();
      if let Some(a) = active.get(&t.id) {
        v["running"] = json!(a.states.lock().clone());
      }
      v
    })
    .collect();
  json!({ "tasks": tasks })
}

pub fn save_task(task: Task) -> Result<Value> {
  let mut t = clean(task);
  if t.name.is_empty() {
    return Err(coded("bad_request", "give the task a name"));
  }
  if t.urls.is_empty() {
    return Err(coded("bad_request", "add at least one site"));
  }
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
  Ok(serde_json::to_value(&t)?)
}

pub fn delete(id: &str) -> Result<()> {
  stop(id);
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
    let Some(t) = all.tasks.iter_mut().find(|t| t.id == id) else { return Err(coded("not_found", "no such task")) };
    t.enabled = enabled;
    t.next_run_at = if enabled { next_run(&t.schedule, Utc::now()) } else { None };
    save(&all)?;
  }
  emit();
  Ok(())
}

/// The profiles a task covers now: its own and those of its groups, not in the trash.
fn targets(t: &Task) -> Vec<Profile> {
  let store = STORE.read();
  let groups: HashSet<&String> = t.group_ids.iter().collect();
  let mut seen = HashSet::new();
  let mut out = Vec::new();
  for p in store.profiles.values() {
    if p.deleted_at.is_some() {
      continue;
    }
    let chosen = t.profile_ids.contains(&p.id) || p.group_id.as_ref().is_some_and(|g| groups.contains(g));
    if chosen && seen.insert(p.id.clone()) {
      out.push(p.clone());
    }
  }
  out.sort_by_key(|p| p.name.to_lowercase());
  out
}

/// Starts a task now (in the background).
pub fn start(id: &str) -> Result<()> {
  let task = TASKS.lock().tasks.iter().find(|t| t.id == id).cloned().ok_or_else(|| coded("not_found", "no such task"))?;
  let active = Arc::new(Active { cancelled: AtomicBool::new(false), states: Mutex::new(HashMap::new()) });
  {
    let mut a = ACTIVE.lock();
    if a.contains_key(id) {
      return Err(coded("busy", "the task is already running"));
    }
    a.insert(id.to_string(), active.clone());
  }
  {
    // The next run counts from this start, so a long run does not pile up.
    let mut all = TASKS.lock();
    if let Some(t) = all.tasks.iter_mut().find(|t| t.id == id) {
      t.last_run_at = Some(Utc::now());
      t.next_run_at = if t.enabled { next_run(&t.schedule, Utc::now()) } else { None };
      let _ = save(&all);
    }
  }
  emit();
  tauri::async_runtime::spawn(async move {
    let summary = run(&task, &active).await;
    ACTIVE.lock().remove(&task.id);
    {
      let mut all = TASKS.lock();
      if let Some(t) = all.tasks.iter_mut().find(|t| t.id == task.id) {
        t.last = Some(summary);
        let _ = save(&all);
      }
    }
    emit();
  });
  Ok(())
}

pub fn stop(id: &str) {
  let Some(a) = ACTIVE.lock().get(id).cloned() else { return };
  a.cancelled.store(true, Ordering::SeqCst);
  let ids: Vec<String> = a.states.lock().keys().cloned().collect();
  tauri::async_runtime::spawn(async move {
    for pid in ids {
      let job = job_id(&pid);
      let _ = engine::get().call("robot.cancel", json!({ "jobId": job }), Duration::from_secs(10)).await;
    }
  });
}

fn job_id(profile: &str) -> String {
  format!("robot:{profile}")
}

async fn run(t: &Task, active: &Arc<Active>) -> Summary {
  let list = targets(t);
  let mut summary = Summary { started_at: Some(Utc::now()), profiles: list.len() as u32, ..Default::default() };
  for p in &list {
    active.states.lock().insert(p.id.clone(), "waiting".into());
  }
  emit();
  let sem = Arc::new(tokio::sync::Semaphore::new(t.concurrency.max(1) as usize));
  let mut handles = Vec::new();
  for p in list {
    let (sem, active, t) = (sem.clone(), active.clone(), t.clone());
    handles.push(tauri::async_runtime::spawn(async move {
      let _permit = sem.acquire_owned().await.ok();
      let entry = run_one(&t, &p, &active).await;
      active.states.lock().insert(p.id.clone(), "done".into());
      emit();
      append_log(&entry);
      entry
    }));
  }
  for h in handles {
    if let Ok(e) = h.await {
      summary.visited += e.visited;
      if e.error.is_none() && !e.cancelled {
        summary.ok += 1;
      } else if e.error.is_some() {
        summary.failed += 1;
      }
    }
  }
  summary.cancelled = active.cancelled.load(Ordering::SeqCst);
  summary.finished_at = Some(Utc::now());
  summary
}

async fn run_one(t: &Task, p: &Profile, active: &Arc<Active>) -> Entry {
  let mut e = Entry {
    task_id: t.id.clone(),
    task_name: t.name.clone(),
    profile_id: p.id.clone(),
    profile_name: p.name.clone(),
    started_at: Some(Utc::now()),
    ..Default::default()
  };
  let set = |s: &str| {
    active.states.lock().insert(p.id.clone(), s.into());
    emit();
  };
  if active.cancelled.load(Ordering::SeqCst) {
    e.cancelled = true;
    return e;
  }
  if is_sealed(p) {
    e.error = Some("[locked] the profile is locked".into());
    return e;
  }
  // A profile the user has open is browsed in place and left open.
  let opened_here = match run_info(&p.id) {
    Some(r) if r.state == "running" => false,
    Some(_) => {
      e.error = Some("[busy] the profile is starting or closing".into());
      return e;
    }
    None => {
      set("opening");
      if let Err(err) = launcher::launch_with(&p.id, t.headless).await {
        e.error = Some(format!("{err:#}"));
        return e;
      }
      true
    }
  };
  if active.cancelled.load(Ordering::SeqCst) {
    e.cancelled = true;
    if opened_here {
      let _ = launcher::close(&p.id).await;
    }
    return e;
  }
  set("browsing");
  let params = json!({
    "id": p.id,
    "jobId": job_id(&p.id),
    "urls": t.urls,
    "pages": t.pages,
    "dwellMin": t.dwell_min,
    "dwellMax": t.dwell_max,
    "scroll": t.scroll,
    "clickLinks": t.click_links,
  });
  // Every site may take its longest stay plus loading.
  let budget = Duration::from_secs(u64::from(t.pages) * (u64::from(t.dwell_max) + 90) + 120);
  match engine::get().call_coded("robot.browse", params, budget).await {
    Ok(r) => {
      e.visited = r["visited"].as_u64().unwrap_or(0) as u32;
      e.failed = r["failed"].as_array().cloned().unwrap_or_default();
      e.cancelled = r["cancelled"].as_bool().unwrap_or(false);
    }
    Err((code, message)) => e.error = Some(format!("[{code}] {message}")),
  }
  if opened_here {
    set("closing");
    if let Err(err) = launcher::close(&p.id).await {
      tracing::warn!(profile = p.id, "cookie robot could not close the profile: {err:#}");
    }
  }
  e.finished_at = Some(Utc::now());
  log_history(&p.id, "robot", json!({ "task": t.name, "visited": e.visited, "failed": e.failed.len(), "error": e.error }));
  e
}

fn append_log(e: &Entry) {
  let _g = LOG_LOCK.lock();
  let file = log_file();
  let mut lines: Vec<String> = std::fs::read_to_string(&file).unwrap_or_default().lines().map(str::to_string).collect();
  if let Ok(line) = serde_json::to_string(e) {
    lines.push(line);
  }
  let start = lines.len().saturating_sub(LOG_MAX_LINES);
  let text = lines[start..].join("\n") + "\n";
  if let Err(err) = paths::write_atomic(&file, text.as_bytes()) {
    tracing::warn!("cookie robot log: {err}");
  }
}

/// The newest log entries first.
pub fn log(limit: usize) -> Vec<Entry> {
  let _g = LOG_LOCK.lock();
  let text = std::fs::read_to_string(log_file()).unwrap_or_default();
  text.lines().rev().filter_map(|l| serde_json::from_str(l).ok()).take(limit.clamp(1, LOG_MAX_LINES)).collect()
}

pub fn clear_log() -> Result<()> {
  let _g = LOG_LOCK.lock();
  match std::fs::remove_file(log_file()) {
    Ok(()) => Ok(()),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
    Err(e) => Err(e.into()),
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn at(s: &str) -> DateTime<Utc> {
    Local.from_local_datetime(&chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()).earliest().unwrap().with_timezone(&Utc)
  }

  #[test]
  fn schedules() {
    let manual = Schedule::default();
    assert_eq!(next_run(&manual, Utc::now()), None);
    let every = Schedule { kind: "interval".into(), every_minutes: 90, ..Default::default() };
    assert_eq!(next_run(&every, at("2026-12-18 10:00")), Some(at("2026-12-18 11:30")));
    let daily = Schedule { kind: "daily".into(), at: "09:30".into(), ..Default::default() };
    assert_eq!(next_run(&daily, at("2026-12-18 08:00")), Some(at("2026-12-18 09:30")));
    assert_eq!(next_run(&daily, at("2026-12-18 09:30")), Some(at("2026-12-19 09:30")));
    // 2026-12-18 is a Friday; Monday and Wednesday only.
    let weekdays = Schedule { kind: "daily".into(), at: "07:00".into(), days: vec![1, 3], ..Default::default() };
    assert_eq!(next_run(&weekdays, at("2026-12-18 08:00")), Some(at("2026-12-21 07:00")));
  }

  #[test]
  fn tasks_are_clamped() {
    let t = clean(Task { pages: 0, dwell_min: 1, dwell_max: 2, concurrency: 99, urls: vec![" a.com ".into(), "".into()], ..Default::default() });
    assert_eq!((t.pages, t.dwell_min, t.dwell_max, t.concurrency), (1, 3, 3, 20));
    assert_eq!(t.urls, vec!["a.com".to_string()]);
  }
}
