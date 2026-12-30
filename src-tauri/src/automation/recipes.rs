//! Recipes (78): the steps a person recorded in a profile, kept to be played
//! back in any profile. The engine records and plays them; this keeps them,
//! checks them, and opens and closes profiles around a recording.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Emitter;

use crate::profiles::launcher::{self, run_info};
use crate::profiles::{app, coded, get as get_profile, is_sealed, new_id};
use crate::{engine, paths};

pub const RECIPES_EVENT: &str = "recipes://changed";
pub const MAX_STEPS: usize = 2000;
/// What a recipe file says it is, so a stray JSON file is not taken for one.
const FILE_FORMAT: &str = "camou-recipe";

/// Kept in step with ACTIONS in the engine's recipes.ts.
pub const ACTIONS: &[&str] = &[
  "navigate",
  "click",
  "fill",
  "type",
  "press",
  "check",
  "uncheck",
  "select",
  "hover",
  "upload",
  "scroll",
  "wait",
  "waitFor",
  "waitForUrl",
  "assertVisible",
  "assertText",
  "assertValue",
  "assertChecked",
  "assertUrl",
  "extract",
  "setVar",
  "screenshot",
  "evaluate",
  "newTab",
  "switchTab",
  "closeTab",
  "goBack",
  "goForward",
  "reload",
  "dialog",
  "stopIf",
];

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Variable {
  pub name: String,
  /// Used when a run gives no value.
  pub value: String,
  pub description: String,
  /// Shown as dots and never written to a run's log.
  pub secret: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Recipe {
  pub id: String,
  pub name: String,
  pub description: String,
  pub variables: Vec<Variable>,
  /// As the engine plays them: {"action": ..., ...}. Opaque here beyond the action.
  pub steps: Vec<Value>,
  pub created_at: Option<DateTime<Utc>>,
  pub updated_at: Option<DateTime<Utc>>,
  pub last_run_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Recipes {
  recipes: Vec<Recipe>,
}

static RECIPES: Lazy<Mutex<Recipes>> = Lazy::new(|| Mutex::new(Recipes::default()));

fn file() -> PathBuf {
  paths::get().root.join("recipes.json")
}

/// What a recipe may hold that is private, kept sealed in the file (vault.rs):
/// the variables' values, and what a step types, picks or looks for (a
/// password typed while recording, say). Selectors and addresses stay plain.
pub(crate) const SECRET_FIELDS: &[&str] = &[
  "recipes.*.variables.*.value",
  "recipes.*.steps.*.value",
  "recipes.*.steps.*.values.*",
  "recipes.*.steps.*.text",
];

fn save_all(r: &Recipes) -> Result<()> {
  hide_secrets(r);
  paths::write_atomic(&file(), &crate::vault::to_vec_sealed(r, SECRET_FIELDS)?)?;
  Ok(())
}

/// The values of variables marked secret are hidden wherever they turn up in
/// the log. What steps type stays visible there: often ordinary words.
fn hide_secrets(r: &Recipes) {
  for v in r.recipes.iter().flat_map(|x| &x.variables).filter(|v| v.secret) {
    crate::logging::hide(&v.value);
  }
}

fn emit() {
  if let Some(app) = app() {
    let _ = app.emit(RECIPES_EVENT, json!({}));
  }
  crate::sync::changed();
}

pub fn init() {
  if let Ok(bytes) = std::fs::read(file()) {
    match crate::vault::from_slice_sealed::<Recipes>(&bytes, SECRET_FIELDS) {
      Ok((r, found)) => {
        // A file from before recipes were sealed: sealed now.
        let reseal = found.plain > 0 && crate::vault::ready();
        if reseal {
          let _ = save_all(&r);
        }
        hide_secrets(&r);
        *RECIPES.lock() = r;
      }
      Err(e) => tracing::warn!("recipes.json is unreadable: {e}"),
    }
  }
}

/// A recipe whose private values are still sealed (the vault had no key when
/// they were read) would type the sealed text: it does not run.
pub fn check_open(r: &Recipe) -> Result<()> {
  let doc = json!({ "recipes": [r] });
  if crate::vault::count_sealed(&doc, SECRET_FIELDS) > 0 {
    return Err(coded("vault_needed", "the encryption vault is not open, so this recipe's private values cannot be read"));
  }
  Ok(())
}

fn valid_var_name(n: &str) -> bool {
  let mut c = n.chars();
  matches!(c.next(), Some(f) if f.is_alphabetic() || f == '_') && c.all(|x| x.is_alphanumeric() || matches!(x, '_' | '.' | '-'))
}

/// A recipe as it may be stored: named, its variables named once each, every
/// step an action the engine knows, and every step with an id.
pub fn clean(mut r: Recipe) -> Result<Recipe> {
  r.name = r.name.trim().chars().take(100).collect();
  r.description = r.description.trim().chars().take(2000).collect();
  if r.name.is_empty() {
    return Err(coded("bad_request", "give the recipe a name"));
  }
  let mut seen = HashSet::new();
  for v in &mut r.variables {
    v.name = v.name.trim().to_string();
    if !valid_var_name(&v.name) {
      return Err(coded("bad_request", format!("\"{}\" is not a usable variable name: letters, digits, _ . and -", v.name)));
    }
    if v.name.starts_with("profile.") {
      return Err(coded("bad_request", format!("{{{{{}}}}} is filled in by the app; pick another name", v.name)));
    }
    if !seen.insert(v.name.to_lowercase()) {
      return Err(coded("bad_request", format!("the variable {} is there twice", v.name)));
    }
  }
  if r.steps.len() > MAX_STEPS {
    return Err(coded("bad_request", format!("a recipe holds at most {MAX_STEPS} steps")));
  }
  for (i, s) in r.steps.iter_mut().enumerate() {
    let Value::Object(o) = s else { return Err(coded("bad_request", format!("step {} is not a step", i + 1))) };
    let action = o.get("action").and_then(Value::as_str).unwrap_or_default();
    if !ACTIONS.contains(&action) {
      return Err(coded("bad_request", format!("step {}: unknown action \"{action}\"", i + 1)));
    }
    if !o.get("id").and_then(Value::as_str).is_some_and(|x| !x.is_empty()) {
      o.insert("id".into(), Value::String(new_id()));
    }
  }
  Ok(r)
}

/* ------------------------------------------------------------ store */

pub fn list() -> Vec<Recipe> {
  RECIPES.lock().recipes.clone()
}

pub fn get(id: &str) -> Result<Recipe> {
  RECIPES.lock().recipes.iter().find(|r| r.id == id).cloned().ok_or_else(|| coded("not_found", "no such recipe"))
}

/// By id, or by name when no recipe has that id.
pub fn find(key: &str) -> Result<Recipe> {
  let all = RECIPES.lock();
  let lower = key.trim().to_lowercase();
  all
    .recipes
    .iter()
    .find(|r| r.id == key)
    .or_else(|| all.recipes.iter().find(|r| r.name.to_lowercase() == lower))
    .cloned()
    .ok_or_else(|| coded("not_found", "no such recipe"))
}

pub fn save(recipe: Recipe) -> Result<Recipe> {
  let mut r = clean(recipe)?;
  {
    let mut all = RECIPES.lock();
    let now = Utc::now();
    if r.id.is_empty() {
      r.id = new_id();
      r.created_at = Some(now);
    } else if let Some(old) = all.recipes.iter().find(|x| x.id == r.id) {
      r.created_at = old.created_at;
      r.last_run_at = old.last_run_at;
    } else {
      r.created_at = Some(now);
    }
    r.updated_at = Some(now);
    match all.recipes.iter_mut().find(|x| x.id == r.id) {
      Some(slot) => *slot = r.clone(),
      None => all.recipes.push(r.clone()),
    }
    save_all(&all)?;
  }
  emit();
  Ok(r)
}

pub fn delete(id: &str) -> Result<()> {
  {
    let mut all = RECIPES.lock();
    let before = all.recipes.len();
    all.recipes.retain(|r| r.id != id);
    if all.recipes.len() == before {
      return Err(coded("not_found", "no such recipe"));
    }
    save_all(&all)?;
  }
  emit();
  let off = super::tasks::recipe_deleted(id);
  if !off.is_empty() {
    tracing::info!(recipe = id, tasks = ?off, "turned off the schedules of a deleted recipe");
  }
  Ok(())
}

pub fn duplicate(id: &str, name: &str) -> Result<Recipe> {
  let mut r = get(id)?;
  r.id = String::new();
  r.name = if name.trim().is_empty() { format!("{} (2)", r.name) } else { name.to_string() };
  r.last_run_at = None;
  for s in &mut r.steps {
    if let Value::Object(o) = s {
      o.remove("id");
    }
  }
  save(r)
}

pub fn touch_run(id: &str) {
  let mut all = RECIPES.lock();
  if let Some(r) = all.recipes.iter_mut().find(|r| r.id == id) {
    r.last_run_at = Some(Utc::now());
    let _ = save_all(&all);
  }
}

/// The file a recipe is shared as. Secret variables leave their values behind.
pub fn to_file(r: &Recipe) -> Value {
  let mut r = r.clone();
  for v in &mut r.variables {
    if v.secret {
      v.value.clear();
    }
  }
  json!({
    "format": FILE_FORMAT,
    "version": 1,
    "recipe": { "name": r.name, "description": r.description, "variables": r.variables, "steps": r.steps },
  })
}

pub fn export(id: &str, path: &Path) -> Result<()> {
  let r = get(id)?;
  std::fs::write(path, serde_json::to_vec_pretty(&to_file(&r))?).with_context(|| format!("could not write {}", path.display()))?;
  Ok(())
}

/// A recipe from a shared file (or the bare recipe object), saved as a new one.
pub fn import_value(v: Value) -> Result<Recipe> {
  let inner = match v.get("format").and_then(Value::as_str) {
    Some(FILE_FORMAT) => v.get("recipe").cloned().unwrap_or(Value::Null),
    Some(other) => return Err(coded("bad_request", format!("this is a \"{other}\" file, not a recipe"))),
    None => v,
  };
  let mut r: Recipe = serde_json::from_value(inner).map_err(|e| coded("bad_request", format!("not a recipe: {e}")))?;
  r.id = String::new();
  r.created_at = None;
  r.last_run_at = None;
  for s in &mut r.steps {
    if let Value::Object(o) = s {
      o.remove("id");
    }
  }
  // A name already taken gets a number.
  let names: HashSet<String> = RECIPES.lock().recipes.iter().map(|x| x.name.to_lowercase()).collect();
  let base = r.name.trim().to_string();
  let mut n = 2;
  while names.contains(&r.name.to_lowercase()) {
    r.name = format!("{base} ({n})");
    n += 1;
  }
  save(r)
}

pub fn import(path: &Path) -> Result<Recipe> {
  let bytes = std::fs::read(path).with_context(|| format!("could not read {}", path.display()))?;
  if bytes.len() > 20 << 20 {
    return Err(coded("too_large", "a recipe file is at most 20 MB"));
  }
  let v: Value = serde_json::from_slice(&bytes).map_err(|e| coded("bad_request", format!("the file is not JSON: {e}")))?;
  import_value(v)
}

/* ------------------------------------------------------------ recording */

struct Recording {
  opened_here: bool,
  engine: String,
}

static RECORDING: Lazy<Mutex<HashMap<String, Recording>>> = Lazy::new(|| Mutex::new(HashMap::new()));

pub fn recording_profiles() -> Vec<String> {
  RECORDING.lock().keys().cloned().collect()
}

/// Opens the profile with a window if it is closed, and starts recording what
/// the person does in it.
pub async fn record_start(profile_id: &str, url: &str) -> Result<Value> {
  let p = get_profile(profile_id)?;
  if is_sealed(&p) {
    return Err(coded("locked", "unlock the profile first"));
  }
  if RECORDING.lock().contains_key(profile_id) {
    return Err(coded("busy", "this profile is already recording"));
  }
  if super::runs::is_busy(profile_id) {
    return Err(coded("busy", "a recipe is running in this profile"));
  }
  let opened_here = match run_info(profile_id) {
    Some(r) if r.state == "running" => false,
    Some(_) => return Err(coded("busy", "the profile is starting or closing")),
    None => {
      launcher::launch_with(profile_id, false).await?;
      true
    }
  };
  RECORDING.lock().insert(profile_id.to_string(), Recording { opened_here, engine: p.engine.clone() });
  let res = engine::get().call_coded("recipe.recordStart", json!({ "id": profile_id, "url": url }), Duration::from_secs(90)).await;
  if let Err((code, message)) = res {
    RECORDING.lock().remove(profile_id);
    if opened_here {
      let _ = launcher::close(profile_id).await;
    }
    return Err(coded(&code, message));
  }
  tracing::info!(profile = profile_id, "recording a recipe");
  Ok(json!({ "openedHere": opened_here, "engine": p.engine }))
}

/// Ends the recording and returns its steps. A profile opened for it is
/// closed; one already open stays, and for Camouwolf the answer says it
/// should be restarted (the recorder's hooks stay in its pages until then).
pub async fn record_stop(profile_id: &str) -> Result<Value> {
  let rec = RECORDING.lock().remove(profile_id);
  let steps = match engine::get().call_coded("recipe.recordStop", json!({ "id": profile_id }), Duration::from_secs(30)).await {
    Ok(v) => v["steps"].clone(),
    Err((code, message)) if code == "not_found" && rec.is_some() => {
      tracing::debug!("recording already gone: {message}");
      json!([])
    }
    Err((code, message)) => return Err(coded(&code, message)),
  };
  let Some(rec) = rec else { return Ok(json!({ "steps": steps, "closed": false, "restartAdvised": false })) };
  let running = run_info(profile_id).is_some();
  let mut closed = false;
  if rec.opened_here && running {
    // "closed" means a replay or a start can follow at once.
    closed = launcher::close_and_wait(profile_id, 60).await.unwrap_or(false);
  }
  Ok(json!({
    "steps": steps,
    "closed": closed,
    "restartAdvised": rec.engine == "camouwolf" && running && !closed,
  }))
}

pub async fn probe(profile_id: &str, selector: &str) -> Result<Value> {
  engine::get()
    .call_coded("recipe.probe", json!({ "id": profile_id, "selector": selector }), Duration::from_secs(20))
    .await
    .map_err(|(code, message)| coded(&code, message))
}

/* ------------------------------------------------------------ sync */

pub fn sync_list() -> Vec<Value> {
  RECIPES.lock().recipes.iter().filter_map(|r| serde_json::to_value(r).ok()).collect()
}

pub fn sync_apply(upserts: Vec<Value>, removes: &[String]) -> Result<()> {
  {
    let mut r = RECIPES.lock();
    crate::sync::local::merge_list(&mut r.recipes, |x: &Recipe| x.id.clone(), upserts, removes);
    save_all(&r)?;
  }
  emit();
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn private_values_are_sealed_in_the_file() {
    crate::vault::init_for_tests();
    let r = Recipe {
      id: "rc1".into(),
      name: "Đăng nhập".into(),
      variables: vec![Variable { name: "pw".into(), value: "hunter2".into(), secret: true, ..Default::default() }],
      steps: vec![
        json!({ "action": "navigate", "url": "https://shop.example/login" }),
        json!({ "action": "fill", "selector": "#password", "value": "S3cretTyped" }),
        json!({ "action": "select", "selector": "#plan", "values": ["gold-plan"] }),
        json!({ "action": "assertText", "selector": "h1", "text": "Xin chào Lan" }),
      ],
      ..Default::default()
    };
    let all = Recipes { recipes: vec![r.clone()] };
    let bytes = crate::vault::to_vec_sealed(&all, SECRET_FIELDS).unwrap();
    let text = String::from_utf8(bytes.clone()).unwrap();
    for private in ["hunter2", "S3cretTyped", "gold-plan", "Xin chào Lan"] {
      assert!(!text.contains(private), "{private} sealed: {text}");
    }
    for plain in ["Đăng nhập", "#password", "https://shop.example/login", "\"pw\""] {
      assert!(text.contains(plain), "{plain} stays readable: {text}");
    }
    let (back, found) = crate::vault::from_slice_sealed::<Recipes>(&bytes, SECRET_FIELDS).unwrap();
    assert_eq!(found.plain, 0);
    assert_eq!(back.recipes[0].variables, r.variables);
    assert_eq!(back.recipes[0].steps, r.steps);
    assert!(check_open(&back.recipes[0]).is_ok());
    // A file from before: read as it is, its values counted as plain (sealed by init).
    let old = serde_json::to_vec(&all).unwrap();
    let (back, found) = crate::vault::from_slice_sealed::<Recipes>(&old, SECRET_FIELDS).unwrap();
    assert_eq!((back.recipes[0].steps[1]["value"].as_str(), found.plain), (Some("S3cretTyped"), 4));
    // A value the vault could not open (no key then) stays sealed: the recipe does not run.
    let doc: Value = serde_json::from_slice(&bytes).unwrap();
    let mut locked = r.clone();
    locked.steps[1]["value"] = doc["recipes"][0]["steps"][1]["value"].clone();
    assert!(check_open(&locked).unwrap_err().to_string().contains("vault"));
  }

  #[test]
  fn recipes_are_checked() {
    let ok = clean(Recipe {
      name: " Đăng nhập ".into(),
      variables: vec![Variable { name: "email".into(), ..Default::default() }],
      steps: vec![json!({ "action": "navigate", "url": "https://a.vn" })],
      ..Default::default()
    })
    .unwrap();
    assert_eq!(ok.name, "Đăng nhập");
    assert!(ok.steps[0]["id"].as_str().is_some_and(|s| !s.is_empty()));
    let bad_action = Recipe { name: "x".into(), steps: vec![json!({ "action": "rm -rf" })], ..Default::default() };
    assert!(clean(bad_action).unwrap_err().to_string().contains("unknown action"));
    let twice = Recipe { name: "x".into(), variables: vec![Variable { name: "a".into(), ..Default::default() }, Variable { name: "A".into(), ..Default::default() }], ..Default::default() };
    assert!(clean(twice).is_err());
    let reserved = Recipe { name: "x".into(), variables: vec![Variable { name: "profile.name".into(), ..Default::default() }], ..Default::default() };
    assert!(clean(reserved).is_err());
    assert!(clean(Recipe { name: "x".into(), variables: vec![Variable { name: "1a".into(), ..Default::default() }], ..Default::default() }).is_err());
  }

  #[test]
  fn shared_files_drop_secrets() {
    let r = Recipe {
      name: "x".into(),
      variables: vec![Variable { name: "pw".into(), value: "hunter2".into(), secret: true, ..Default::default() }, Variable { name: "site".into(), value: "a.vn".into(), ..Default::default() }],
      ..Default::default()
    };
    let f = to_file(&r);
    assert_eq!(f["format"], FILE_FORMAT);
    assert_eq!(f["recipe"]["variables"][0]["value"], "");
    assert_eq!(f["recipe"]["variables"][1]["value"], "a.vn");
  }
}
