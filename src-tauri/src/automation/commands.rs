//! The window's commands for recipes, runs, tables and scheduled tasks.

use std::path::PathBuf;

use chrono::Utc;
use serde_json::{json, Value};

use super::recipes::{self, Recipe};
use super::runs::{self, Run, RunRequest};
use super::schedule::Cron;
use super::tables::{self, TableInfo};
use super::tasks::{self, Task};

type CmdResult<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
  format!("{e:#}")
}

/* ------------------------------------------------------------ recipes */

#[tauri::command]
pub fn recipes_list() -> Vec<Recipe> {
  recipes::list()
}

#[tauri::command]
pub fn recipe_save(recipe: Recipe) -> CmdResult<Recipe> {
  recipes::save(recipe).map_err(err)
}

#[tauri::command]
pub fn recipe_delete(id: String) -> CmdResult<()> {
  recipes::delete(&id).map_err(err)
}

#[tauri::command]
pub fn recipe_used_by(id: String) -> Vec<String> {
  tasks::using_recipe(&id)
}

#[tauri::command]
pub fn recipe_duplicate(id: String, name: String) -> CmdResult<Recipe> {
  recipes::duplicate(&id, &name).map_err(err)
}

#[tauri::command]
pub fn recipe_export(id: String, path: PathBuf) -> CmdResult<()> {
  recipes::export(&id, &path).map_err(err)
}

#[tauri::command]
pub fn recipe_import(path: PathBuf) -> CmdResult<Recipe> {
  recipes::import(&path).map_err(err)
}

#[tauri::command]
pub async fn recipe_record_start(profile_id: String, url: String) -> CmdResult<Value> {
  recipes::record_start(&profile_id, &url).await.map_err(err)
}

#[tauri::command]
pub async fn recipe_record_stop(profile_id: String) -> CmdResult<Value> {
  recipes::record_stop(&profile_id).await.map_err(err)
}

#[tauri::command]
pub fn recipe_recording() -> Vec<String> {
  recipes::recording_profiles()
}

#[tauri::command]
pub async fn recipe_probe(profile_id: String, selector: String) -> CmdResult<Value> {
  recipes::probe(&profile_id, &selector).await.map_err(err)
}

/* ------------------------------------------------------------ runs */

#[tauri::command]
pub fn recipe_run(request: RunRequest) -> CmdResult<String> {
  runs::start(request).map_err(err)
}

#[tauri::command]
pub fn runs_list(limit: usize, recipe_id: Option<String>) -> Vec<Run> {
  runs::list(limit, recipe_id.as_deref())
}

#[tauri::command]
pub fn run_get(id: String) -> CmdResult<Run> {
  runs::get(&id).map_err(err)
}

#[tauri::command]
pub fn run_cancel(id: String) -> CmdResult<()> {
  runs::cancel(&id).map_err(err)
}

#[tauri::command]
pub fn runs_clear() -> CmdResult<()> {
  runs::clear_log().map_err(err)
}

/* ------------------------------------------------------------ tables */

#[tauri::command]
pub fn tables_list() -> Vec<TableInfo> {
  tables::list()
}

#[tauri::command]
pub fn table_rows(key: String, offset: usize, limit: usize, search: String) -> CmdResult<tables::Page> {
  tables::rows(&key, offset, limit, &search).map_err(err)
}

#[tauri::command]
pub fn table_create(name: String, columns: Vec<String>) -> CmdResult<TableInfo> {
  tables::create(&name, columns).map_err(err)
}

#[tauri::command]
pub fn table_rename(key: String, name: String) -> CmdResult<TableInfo> {
  tables::rename(&key, &name).map_err(err)
}

#[tauri::command]
pub fn table_delete(key: String) -> CmdResult<()> {
  tables::delete(&key).map_err(err)
}

#[tauri::command]
pub fn table_clear(key: String) -> CmdResult<TableInfo> {
  tables::clear(&key).map_err(err)
}

#[tauri::command]
pub fn table_delete_rows(key: String, positions: Vec<usize>) -> CmdResult<TableInfo> {
  tables::delete_rows(&key, positions).map_err(err)
}

#[tauri::command]
pub fn table_add_row(key: String) -> CmdResult<TableInfo> {
  tables::add_row(&key).map_err(err)
}

#[tauri::command]
pub fn table_set_cell(key: String, position: usize, column: String, value: String) -> CmdResult<TableInfo> {
  tables::set_cell(&key, position, &column, &value).map_err(err)
}

#[tauri::command]
pub fn table_set_columns(key: String, columns: Vec<String>) -> CmdResult<TableInfo> {
  tables::set_columns(&key, columns).map_err(err)
}

#[tauri::command]
pub fn table_import_csv(path: PathBuf, name: String) -> CmdResult<TableInfo> {
  tables::import_csv(&path, &name).map_err(err)
}

#[tauri::command]
pub fn table_export(key: String, path: PathBuf, format: String) -> CmdResult<usize> {
  tables::export(&key, &path, &format).map_err(err)
}

/* ------------------------------------------------------------ tasks */

#[tauri::command]
pub fn tasks_list() -> Value {
  tasks::list()
}

#[tauri::command]
pub fn task_save(task: Task) -> CmdResult<Task> {
  tasks::save_task(task).map_err(err)
}

#[tauri::command]
pub fn task_delete(id: String) -> CmdResult<()> {
  tasks::delete(&id).map_err(err)
}

#[tauri::command]
pub fn task_set_enabled(id: String, enabled: bool) -> CmdResult<()> {
  tasks::set_enabled(&id, enabled).map_err(err)
}

#[tauri::command]
pub fn task_run(id: String) -> CmdResult<String> {
  tasks::start(&id, "manual").map_err(err)
}

#[tauri::command]
pub fn task_stop(id: String) -> CmdResult<()> {
  tasks::stop(&id).map_err(err)
}

/// The next times a cron line runs, or why it cannot.
#[tauri::command]
pub fn cron_preview(line: String) -> Value {
  match Cron::parse(&line) {
    Ok(c) => {
      let mut times = Vec::new();
      let mut from = Utc::now();
      for _ in 0..5 {
        match c.next_after(from) {
          Some(t) => {
            times.push(t);
            from = t;
          }
          None => break,
        }
      }
      json!({ "ok": true, "times": times })
    }
    Err(e) => json!({ "ok": false, "error": e }),
  }
}

/* ------------------------------------------------------------ AI agent and MCP */

use super::agent::{self, ChatInfo, Notify};
use super::handoff;

#[tauri::command]
pub fn agent_settings_get() -> Value {
  agent::settings_view()
}

#[tauri::command]
pub fn agent_settings_save(input: Value) -> CmdResult<Value> {
  agent::save_settings(input).map_err(err)
}

#[tauri::command]
pub async fn agent_check(input: Value) -> CmdResult<Value> {
  agent::check(input).await.map_err(err)
}

#[tauri::command]
pub fn agent_chats() -> Vec<ChatInfo> {
  agent::list()
}

#[tauri::command]
pub fn agent_chat_get(id: String) -> CmdResult<Value> {
  agent::get(&id).map_err(err)
}

#[tauri::command]
pub fn agent_chat_new(title: Option<String>, profiles: Option<Vec<String>>) -> CmdResult<Value> {
  agent::create(title.as_deref().unwrap_or(""), profiles).map_err(err)
}

#[tauri::command]
pub fn agent_chat_update(id: String, input: Value) -> CmdResult<Value> {
  agent::update(&id, input).map_err(err)
}

#[tauri::command]
pub fn agent_chat_delete(id: String) -> CmdResult<()> {
  agent::delete(&id).map_err(err)
}

#[tauri::command]
pub fn agent_send(id: String, text: String) -> CmdResult<()> {
  agent::send(&id, &text).map_err(err)
}

#[tauri::command]
pub async fn agent_stop(id: String) -> CmdResult<()> {
  agent::stop(&id).await.map_err(err)
}

/// Open questions and taken-over profiles (handoff.rs).
#[tauri::command]
pub fn agent_handoff() -> Value {
  handoff::view()
}

#[tauri::command]
pub async fn agent_answer(question_id: String, answer: Option<String>, dismiss: Option<bool>) -> CmdResult<()> {
  handoff::answer(&question_id, answer.as_deref(), dismiss.unwrap_or(false)).await.map_err(err)
}

/// The user takes a running profile from the agent (in a chat, or for any agent using it).
#[tauri::command]
pub async fn agent_take_over(profile_id: String, chat_id: Option<String>, reason: Option<String>) -> CmdResult<Value> {
  let t = handoff::TakeOver { by: "user".into(), source: "user".into(), reason: reason.unwrap_or_default(), chat: chat_id };
  let h = handoff::take_over(&profile_id, t).await.map_err(err)?;
  Ok(serde_json::to_value(h).unwrap_or_default())
}

#[tauri::command]
pub async fn agent_return_control(profile_id: String, note: Option<String>) -> CmdResult<()> {
  handoff::give_back_profile(&profile_id, note.as_deref()).await.map(|_| ()).map_err(err)
}

/// Puts a taken-over profile's tab and window in front again.
#[tauri::command]
pub async fn agent_show_profile(profile_id: String) -> CmdResult<()> {
  handoff::show(&profile_id).await.map_err(err)
}

#[tauri::command]
pub async fn task_test_notice(notify: Notify) -> CmdResult<()> {
  agent::test_notice(notify).await.map_err(err)
}

/// What an AI client needs to start the MCP bridge: this program's path.
#[tauri::command]
pub fn mcp_command() -> Value {
  // An AppImage runs from a temporary mount; the file the user keeps is $APPIMAGE.
  let exe = std::env::var("APPIMAGE").ok().filter(|p| !p.is_empty()).map(PathBuf::from).or_else(|| std::env::current_exe().ok());
  json!({ "command": exe.map(|p| p.to_string_lossy().into_owned()), "args": ["--mcp"] })
}
