//! Tools for AI agents: the same list for the MCP server (80) and the app's
//! own agent (81). Each one has a JSON schema; its input is checked against
//! it before anything runs, since a model's input is not to be trusted.
//!
//! Browser tools read the page as an accessibility snapshot whose elements
//! carry refs ("e12") and act on an element by its ref (engine/src/agentBrowser.ts).
//! A caller can be held to some profiles (an agent task); profiles a recipe
//! run is using are left alone, and so are profiles the user has taken over
//! (handoff.rs): the app's agent waits for them, MCP clients are refused.

use std::collections::HashSet;
use std::time::Duration;

use anyhow::{anyhow, Result};
use chrono::Utc;
use serde_json::{json, Map, Value};

use super::{handoff, recipes, runs, tables};
use crate::engine;
use crate::profiles::launcher::{self, LaunchOpts};
use crate::profiles::model::Profile;
use crate::profiles::{self, coded, secure, STORE};

/// Who is calling, and which profiles it may use.
#[derive(Debug, Clone, Default)]
pub struct Scope {
  /// None: every profile.
  pub profiles: Option<HashSet<String>>,
  /// "mcp" or "agent".
  pub source: String,
  /// The app's agent: the chat it works in.
  pub chat: Option<String>,
  /// Recipe runs this call started: the agent's Stop cancels them.
  pub started: std::sync::Arc<parking_lot::Mutex<Started>>,
}

/// What a tool call started, for the agent's Stop.
#[derive(Debug, Default)]
pub struct Started {
  /// Stop was pressed: start nothing more.
  pub stopped: bool,
  pub runs: Vec<String>,
}

/// A tool's answer, in MCP's content shape: [{type: "text", text}] and
/// [{type: "image", data, mimeType}].
#[derive(Debug, Clone, Default)]
pub struct Output {
  pub content: Vec<Value>,
  pub is_error: bool,
  /// The app's agent: the user has the profile this call was for (or is
  /// about to take it: request_takeover); the engine waits for it back.
  pub hold: Option<Value>,
}

impl Output {
  fn text(t: impl Into<String>) -> Self {
    Self { content: vec![json!({ "type": "text", "text": t.into() })], ..Default::default() }
  }
  fn json(v: &Value) -> Self {
    Self::text(serde_json::to_string_pretty(v).unwrap_or_default())
  }
  pub fn error(t: impl Into<String>) -> Self {
    Self { content: vec![json!({ "type": "text", "text": t.into() })], is_error: true, ..Default::default() }
  }
  pub fn to_value(&self) -> Value {
    let mut v = json!({ "content": self.content, "isError": self.is_error });
    if let Some(h) = &self.hold {
      v["hold"] = h.clone();
    }
    v
  }
}

/* ------------------------------------------------------------ definitions */

fn def(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
  json!({
    "name": name,
    "description": description,
    "input_schema": { "type": "object", "properties": properties, "required": required, "additionalProperties": false },
  })
}

fn profile_prop() -> Value {
  json!({ "type": "string", "description": "The profile's id or exact name (from list_profiles)." })
}

fn ref_prop() -> Value {
  json!({ "type": "string", "description": "The element's ref from the latest snapshot, like \"e12\"." })
}

fn snapshot_prop() -> Value {
  json!({ "type": "boolean", "description": "Return the page's new snapshot after acting (default true). Set false when you will not look at the page next." })
}

/// Every tool: name, description, input_schema.
pub fn definitions() -> Vec<Value> {
  vec![
    def(
      "list_profiles",
      "List the browser profiles in Camou Manager: id, name, engine (camouwolf is Chromium, camoucat is Firefox), OS, group, tags, whether it is running and its proxy host. Call this first to find the profile a task is about.",
      json!({
        "search": { "type": "string", "description": "Part of the name or notes." },
        "group": { "type": "string", "description": "A group's name." },
        "tag": { "type": "string" },
        "running_only": { "type": "boolean" },
      }),
      &[],
    ),
    def(
      "create_profiles",
      "Create new browser profiles with a fresh, real fingerprint each. Only when the user asks for new profiles.",
      json!({
        "name": { "type": "string", "description": "The name, or a pattern for several: {n} is the number, {0n} padded." },
        "count": { "type": "integer", "description": "How many (1-100, default 1)." },
        "engine": { "type": "string", "enum": ["camouwolf", "camoucat"], "description": "camouwolf (Chromium) or camoucat (Firefox); the app's default when left out." },
        "os": { "type": "string", "enum": ["auto", "windows", "macos", "linux"] },
        "proxy": { "type": "string", "description": "One proxy line: socks5://user:pass@host:port, host:port:user:pass, or a vless:// link." },
        "group": { "type": "string", "description": "A group's name." },
        "tags": { "type": "array", "items": { "type": "string" } },
        "notes": { "type": "string" },
      }),
      &["name"],
    ),
    def(
      "start_profile",
      "Open a profile's browser (it keeps its own cookies, fingerprint and proxy). Needed before any browser_ tool on that profile. Opening one that is already open does nothing.",
      json!({ "profile": profile_prop(), "headless": { "type": "boolean", "description": "Without a window (default false)." }, "url": { "type": "string", "description": "A page to open once it is up." } }),
      &["profile"],
    ),
    def("stop_profile", "Close a profile's browser and save its data. Do it when the work on that profile is done, unless the user wants it left open.", json!({ "profile": profile_prop() }), &["profile"]),
    def(
      "browser_tabs",
      "List, open, switch to or close tabs of a running profile. The other browser_ tools work on the current tab.",
      json!({
        "profile": profile_prop(),
        "action": { "type": "string", "enum": ["list", "new", "select", "close"], "description": "Default list." },
        "index": { "type": "integer", "description": "The tab for select and close, from the list." },
        "url": { "type": "string", "description": "For new: the page to open." },
      }),
      &["profile"],
    ),
    def(
      "browser_navigate",
      "Go to a URL in the current tab of a running profile, or back, forward or reload. Answers with the page's snapshot.",
      json!({
        "profile": profile_prop(),
        "url": { "type": "string" },
        "action": { "type": "string", "enum": ["go", "back", "forward", "reload"], "description": "Default go (needs url)." },
        "snapshot": snapshot_prop(),
      }),
      &["profile"],
    ),
    def(
      "browser_snapshot",
      "Read the current page as an accessibility tree: roles, names, values and a ref for each element. Take one before acting on a page you have not seen; refs from older snapshots stop working once the page changes.",
      json!({ "profile": profile_prop() }),
      &["profile"],
    ),
    def(
      "browser_click",
      "Click an element by its ref.",
      json!({
        "profile": profile_prop(),
        "ref": ref_prop(),
        "element": { "type": "string", "description": "What the element is, in a few words, for the log (\"Sign in button\")." },
        "double_click": { "type": "boolean" },
        "button": { "type": "string", "enum": ["left", "right", "middle"] },
        "snapshot": snapshot_prop(),
      }),
      &["profile", "ref"],
    ),
    def(
      "browser_type",
      "Type text into an input by its ref, replacing what is there. Write {{totp}} (or {{totp:label}}) for the profile's current 2FA code: the app puts the code in without showing it to you.",
      json!({
        "profile": profile_prop(),
        "ref": ref_prop(),
        "element": { "type": "string", "description": "What the field is, for the log." },
        "text": { "type": "string" },
        "submit": { "type": "boolean", "description": "Press Enter afterwards." },
        "slowly": { "type": "boolean", "description": "Key by key like a person (for pages that react to typing)." },
        "snapshot": snapshot_prop(),
      }),
      &["profile", "ref", "text"],
    ),
    def(
      "browser_select_option",
      "Pick options in a select (combobox) by its ref.",
      json!({ "profile": profile_prop(), "ref": ref_prop(), "values": { "type": "array", "items": { "type": "string" }, "description": "The options' labels as the snapshot shows them." }, "snapshot": snapshot_prop() }),
      &["profile", "ref", "values"],
    ),
    def("browser_hover", "Move the mouse over an element by its ref (menus that open on hover).", json!({ "profile": profile_prop(), "ref": ref_prop(), "snapshot": snapshot_prop() }), &["profile", "ref"]),
    def(
      "browser_press_key",
      "Press a key or combination in the current tab: Enter, Escape, Tab, ArrowDown, Control+A.",
      json!({ "profile": profile_prop(), "key": { "type": "string" }, "snapshot": snapshot_prop() }),
      &["profile", "key"],
    ),
    def(
      "browser_scroll",
      "Scroll the current tab by screens (pages that load more as you scroll).",
      json!({ "profile": profile_prop(), "direction": { "type": "string", "enum": ["down", "up"] }, "pages": { "type": "number", "description": "How many screens (default 1)." }, "snapshot": snapshot_prop() }),
      &["profile"],
    ),
    def(
      "browser_wait",
      "Wait for text to show up or go away on the page, or for some seconds (at most 60).",
      json!({ "profile": profile_prop(), "text": { "type": "string" }, "text_gone": { "type": "string" }, "seconds": { "type": "number" }, "snapshot": snapshot_prop() }),
      &["profile"],
    ),
    def(
      "browser_screenshot",
      "Take a picture of the current tab (or one element). Use it when the snapshot is not enough: images, layout, captchas, charts.",
      json!({ "profile": profile_prop(), "full_page": { "type": "boolean" }, "ref": { "type": "string", "description": "Only this element." } }),
      &["profile"],
    ),
    def(
      "browser_get_text",
      "Read the visible text of the page, or of one element by its ref: articles, tables, long lists.",
      json!({ "profile": profile_prop(), "ref": { "type": "string" } }),
      &["profile"],
    ),
    def(
      "request_takeover",
      "Ask the user to take control of a running profile and do something only a person can: solve a captcha, log in, pass a 2FA or identity check. Its window comes to the front for them. Your browser tools on that profile wait until they give it back; you then get their note and the page as it is.",
      json!({
        "profile": profile_prop(),
        "reason": { "type": "string", "description": "What the user should do, in a sentence, in the user's language (\"Solve the captcha, then log in\")." },
      }),
      &["profile", "reason"],
    ),
    def("list_recipes", "List the saved recipes (recorded browser steps that replay on profiles), with their variables.", json!({}), &[]),
    def(
      "run_recipe",
      "Run a saved recipe on profiles and wait for the result. Prefer it over clicking by hand when a recipe already does the job.",
      json!({
        "recipe": { "type": "string", "description": "The recipe's id or name." },
        "profiles": { "type": "array", "items": { "type": "string" }, "description": "Profile ids or names." },
        "groups": { "type": "array", "items": { "type": "string" }, "description": "Group names: every profile in them." },
        "vars": { "type": "object", "description": "Values for the recipe's variables.", "additionalProperties": { "type": "string" } },
        "wait_seconds": { "type": "integer", "description": "How long to wait for the end (default 300, at most 1800). 0 returns at once with the run's id." },
      }),
      &["recipe"],
    ),
    def("get_run", "How a recipe run is going or how it ended.", json!({ "run": { "type": "string" } }), &["run"]),
    def("list_tables", "List the data tables (names, columns, row counts).", json!({}), &[]),
    def(
      "read_table",
      "Read rows of a data table.",
      json!({ "table": { "type": "string", "description": "The table's id or name." }, "offset": { "type": "integer" }, "limit": { "type": "integer", "description": "Default 100, at most 1000." }, "search": { "type": "string" } }),
      &["table"],
    ),
    def(
      "save_rows",
      "Add rows to a data table, making it when no table has that name. Use it to keep what you collected so the user can view and export it.",
      json!({
        "table": { "type": "string", "description": "The table's name." },
        "rows": { "type": "array", "items": { "type": "object", "additionalProperties": true }, "description": "Objects: column name to value." },
      }),
      &["table", "rows"],
    ),
  ]
}

/// What the app's own agent gets: every tool, and ask_user, which its loop
/// answers in the chat (engine/src/agent.ts). MCP clients ask their user in
/// their own chat; this server's plain JSON answers carry no elicitation.
pub fn agent_definitions() -> Vec<Value> {
  let mut list = definitions();
  list.push(def(
    "ask_user",
    "Ask the user a question and wait for the answer: a choice only they can make, information you do not have (which account, a code sent to their phone), or a go-ahead before something that cannot be undone. Offer choices when the answers are known. Do not ask what you can find out with the tools.",
    json!({
      "question": { "type": "string", "description": "The question, short and clear, in the user's language." },
      "choices": { "type": "array", "items": { "type": "string" }, "description": "Answers to pick from (at most 8); the user can still write their own." },
      "timeout_minutes": { "type": "number", "description": "How long to wait (default 10, at most 120). Without an answer you are told so and go on." },
    }),
    &["question"],
  ));
  list
}

/// The definitions in MCP's shape (inputSchema).
pub fn mcp_definitions() -> Vec<Value> {
  definitions()
    .into_iter()
    .map(|d| json!({ "name": d["name"], "description": d["description"], "inputSchema": d["input_schema"] }))
    .collect()
}

/* ------------------------------------------------------------ input checks */

/// Checks a value against the small JSON schemas above: types, enums,
/// required and unknown keys, array items. Says what is wrong.
pub fn validate(schema: &Value, v: &Value, at: &str) -> Result<(), String> {
  let here = if at.is_empty() { "the input".to_string() } else { at.to_string() };
  let ok = match schema["type"].as_str() {
    Some("object") => v.is_object(),
    Some("array") => v.is_array(),
    Some("string") => v.is_string(),
    Some("integer") => v.as_i64().is_some() || v.as_u64().is_some(),
    Some("number") => v.is_number(),
    Some("boolean") => v.is_boolean(),
    _ => true,
  };
  if !ok {
    return Err(format!("{here} must be {}", schema["type"].as_str().unwrap_or("something else")));
  }
  if let Some(options) = schema["enum"].as_array() {
    if !options.contains(v) {
      return Err(format!("{here} must be one of {}", Value::Array(options.clone())));
    }
  }
  if let (Some(o), Some(props)) = (v.as_object(), schema["properties"].as_object()) {
    for r in schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str) {
      if o.get(r).is_none_or(Value::is_null) {
        return Err(format!("{r} is required"));
      }
    }
    for (k, val) in o {
      match props.get(k) {
        Some(s) => {
          if !val.is_null() {
            validate(s, val, k)?;
          }
        }
        None if schema["additionalProperties"] == json!(false) => return Err(format!("unknown field {k}")),
        None => {}
      }
    }
  }
  if let (Some(items), Some(list)) = (schema.get("items"), v.as_array()) {
    for (i, item) in list.iter().enumerate() {
      validate(items, item, &format!("{here}[{i}]"))?;
    }
  }
  if let (Some(extra), Some(o)) = (schema.get("additionalProperties").filter(|a| a.is_object()), v.as_object()) {
    if schema.get("properties").is_none() {
      for (k, val) in o {
        validate(extra, val, k)?;
      }
    }
  }
  Ok(())
}

/* ------------------------------------------------------------ calling */

/// Runs a tool. A failure is an error result the model can read, never a panic.
pub async fn call(name: &str, input: Value, scope: &Scope) -> Output {
  let input = if input.is_null() { json!({}) } else { input };
  let Some(d) = definitions().into_iter().find(|d| d["name"] == name) else {
    return Output::error(format!("unknown tool {name}"));
  };
  if let Err(e) = validate(&d["input_schema"], &input, "") {
    return Output::error(format!("Invalid input: {e}. The input was {input}"));
  }
  // The profiles this call is for: one the user has in hand is left alone.
  let mut named = Vec::new();
  for key in names(&input["profiles"]).into_iter().chain(s(&input, "profile").map(str::to_string)) {
    if let Ok(p) = profile(&key, scope) {
      if let Some(chat) = &scope.chat {
        handoff::drove(chat, &p.id);
      }
      named.push(p);
    }
  }
  if name != "request_takeover" {
    if let Some(h) = named.iter().find_map(|p| handoff::held(&p.id)) {
      return taken_over(h, scope);
    }
  }
  let mut out = match run(name, &input, scope).await {
    Ok(out) => out,
    Err(e) => {
      let (code, message) = crate::api::split_code(&format!("{e:#}"));
      Output::error(if code == "error" { message } else { format!("{message} ({code})") })
    }
  };
  // A note the user left for the MCP client that asked them to take over.
  if scope.source == "mcp" && !out.is_error {
    if let Some((p, note)) = named.iter().find_map(|p| handoff::take_mcp_note(&p.id).map(|n| (p, n))) {
      out.content.insert(0, json!({ "type": "text", "text": format!("Note from the user, who had control of \"{}\" and gave it back: {note}", p.name) }));
    }
  }
  out
}

/// A call on a profile the user has taken over: the app's agent waits for it
/// (the engine reads `hold`), an MCP client is told to come back later.
fn taken_over(h: handoff::Hold, scope: &Scope) -> Output {
  let why = if h.reason.is_empty() { String::new() } else { format!(" ({})", h.reason) };
  if let Some(chat) = &scope.chat {
    let h = handoff::attach(&h.profile_id, chat).unwrap_or(h);
    let mut out = Output::error(format!("The user has control of \"{}\"{why}; this call was not run. Wait for them to give it back.", h.profile_name));
    out.hold = Some(h.for_engine());
    return out;
  }
  Output::error(format!(
    "The user has taken control of \"{}\"{why}. Browser actions on it are refused until they give it back: try again in a little while, and take a new snapshot first, since the page may have changed.",
    h.profile_name
  ))
}

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
  v[k].as_str().map(str::trim).filter(|x| !x.is_empty())
}

/// A profile by id or name, that the caller may use.
fn profile(key: &str, scope: &Scope) -> Result<Profile> {
  let lower = key.trim().to_lowercase();
  let p = {
    let store = STORE.read();
    store
      .profiles
      .get(key.trim())
      .filter(|p| p.deleted_at.is_none())
      .cloned()
      .or_else(|| store.profiles.values().find(|p| p.deleted_at.is_none() && p.name.to_lowercase() == lower).cloned())
  }
  .ok_or_else(|| coded("not_found", format!("no profile \"{key}\"; list_profiles shows them")))?;
  if let Some(allowed) = &scope.profiles {
    if !allowed.contains(&p.id) {
      return Err(coded("forbidden", format!("\"{}\" is not one of the profiles this task may use", p.name)));
    }
  }
  Ok(p)
}

fn group_name(id: Option<&String>) -> String {
  let store = STORE.read();
  id.and_then(|g| store.library.groups.iter().find(|x| &x.id == g)).map(|g| g.name.clone()).unwrap_or_default()
}

/// A running profile a recipe run is not using.
fn running(key: &Value, scope: &Scope) -> Result<Profile> {
  let p = profile(key.as_str().unwrap_or_default(), scope)?;
  if !launcher::run_info(&p.id).is_some_and(|r| r.state == "running" || r.state == "unresponsive") {
    return Err(coded("not_running", format!("\"{}\" is not running: call start_profile first", p.name)));
  }
  if runs::is_busy(&p.id) {
    return Err(coded("busy", format!("a recipe run is using \"{}\" right now; wait for it to end", p.name)));
  }
  Ok(p)
}

async fn browser(method: &str, params: Value) -> Result<Value> {
  engine::get()
    .call_coded(&format!("browser.{method}"), params, Duration::from_secs(120))
    .await
    .map_err(|(code, message)| if code == "error" { anyhow!(message) } else { coded(&code, message) })
}

/// A page state from the engine as text: where the tab is, then the snapshot.
fn page_text(v: &Value, note: &str) -> Output {
  let mut out = String::new();
  if !note.is_empty() {
    out.push_str(note);
    out.push('\n');
  }
  out.push_str(&format!("Page: {} ({})\n", v["title"].as_str().unwrap_or(""), v["url"].as_str().unwrap_or("")));
  if let Some(tabs) = v["tabs"].as_array() {
    out.push_str(&format!("Tabs:\n{}\n", serde_json::to_string_pretty(tabs).unwrap_or_default()));
  }
  if let Some(snap) = v["snapshot"].as_str() {
    out.push_str("Snapshot:\n");
    out.push_str(snap);
  }
  Output::text(out)
}

/// {{totp}} and {{totp:label}}: the profile's code at this moment, put in here
/// so the model never needs the secret.
fn fill_totp(text: &str, p: &Profile) -> Result<String> {
  let re = regex::Regex::new(r"\{\{\s*totp(?::([^}]*))?\s*\}\}").expect("valid regex");
  if !re.is_match(text) {
    return Ok(text.to_string());
  }
  let now = Utc::now().timestamp().max(0) as u64;
  let mut err = None;
  let out = re
    .replace_all(text, |c: &regex::Captures| {
      let want = c.get(1).map(|m| m.as_str().trim().to_lowercase());
      let entry = p.totp.iter().find(|t| want.as_ref().is_none_or(|w| t.label.to_lowercase() == *w || t.issuer.to_lowercase() == *w));
      match entry {
        Some(t) => match secure::totp_code(&t.secret, &t.algorithm, t.digits, t.period, now) {
          Ok((code, _)) => code,
          Err(e) => {
            err = Some(e.to_string());
            String::new()
          }
        },
        None => {
          err = Some(match want {
            Some(w) => format!("\"{}\" has no 2FA code labelled \"{w}\"", p.name),
            None => format!("\"{}\" has no 2FA code", p.name),
          });
          String::new()
        }
      }
    })
    .into_owned();
  match err {
    Some(e) => Err(coded("bad_request", e)),
    None => Ok(out),
  }
}

async fn wait_running(id: &str) -> Result<()> {
  for _ in 0..720 {
    match launcher::run_info(id).map(|r| r.state) {
      Some(s) if s == "running" || s == "unresponsive" => return Ok(()),
      Some(_) => tokio::time::sleep(Duration::from_millis(250)).await,
      None => return Err(coded("not_running", "the profile closed while it was opening")),
    }
  }
  Err(coded("timeout", "the profile did not finish opening"))
}

fn names(v: &Value) -> Vec<String> {
  v.as_array().into_iter().flatten().filter_map(|x| x.as_str().map(str::to_string)).collect()
}

async fn run(name: &str, v: &Value, scope: &Scope) -> Result<Output> {
  match name {
    "list_profiles" => {
      let search = s(v, "search").map(str::to_lowercase);
      let group = s(v, "group").map(str::to_lowercase);
      let tag = s(v, "tag").map(str::to_lowercase);
      let only_running = v["running_only"].as_bool().unwrap_or(false);
      let list: Vec<Profile> = STORE.read().profiles.values().filter(|p| p.deleted_at.is_none()).cloned().collect();
      let mut items: Vec<Value> = list
        .iter()
        .filter(|p| scope.profiles.as_ref().is_none_or(|a| a.contains(&p.id)))
        .filter(|p| search.as_ref().is_none_or(|q| p.name.to_lowercase().contains(q) || p.notes.to_lowercase().contains(q)))
        .filter(|p| group.as_ref().is_none_or(|g| group_name(p.group_id.as_ref()).to_lowercase() == *g))
        .filter(|p| tag.as_ref().is_none_or(|t| p.tags.iter().any(|x| x.to_lowercase() == *t)))
        .map(|p| {
          let state = launcher::run_info(&p.id).map(|r| r.state);
          json!({
            "id": p.id,
            "name": p.name,
            "engine": p.engine,
            "os": p.os,
            "group": group_name(p.group_id.as_ref()),
            "tags": p.tags,
            "running": state.is_some(),
            "state": state,
            "proxy": if p.proxy.kind == "none" || p.proxy.host.is_empty() { Value::Null } else { json!(format!("{}://{}:{}", p.proxy.kind, p.proxy.host, p.proxy.port)) },
            "twoFactor": p.totp.iter().map(|t| if t.label.is_empty() { t.issuer.clone() } else { t.label.clone() }).collect::<Vec<_>>(),
            "locked": profiles::is_sealed(p),
            "userControl": handoff::held(&p.id).is_some(),
          })
        })
        .filter(|p| !only_running || p["running"] == json!(true))
        .collect();
      items.sort_by_key(|p| p["name"].as_str().unwrap_or("").to_lowercase());
      let total = items.len();
      items.truncate(300);
      Ok(Output::json(&json!({ "total": total, "profiles": items })))
    }
    "create_profiles" => {
      if scope.profiles.is_some() {
        return Err(coded("forbidden", "this task may only use its own profiles"));
      }
      let count = v["count"].as_u64().unwrap_or(1).clamp(1, 100);
      let mut settings = Map::new();
      for k in ["engine", "os", "proxy", "group", "tags", "notes"] {
        if !v[k].is_null() {
          settings.insert(k.into(), v[k].clone());
        }
      }
      let name = s(v, "name").unwrap_or("Profile");
      let mut body = json!({ "settings": Value::Object(settings), "count": count });
      if count > 1 || name.contains('{') {
        body["namePattern"] = json!(if name.contains('{') { name.to_string() } else { format!("{name} {{n}}") });
      } else {
        body["settings"]["name"] = json!(name);
      }
      let r = crate::api::routes::create_profiles_value(body).await.map_err(|e| coded(&e.code, &e.message))?;
      let made: Vec<Value> = r["items"].as_array().into_iter().flatten().map(|p| json!({ "id": p["id"], "name": p["name"], "engine": p["engine"], "os": p["os"] })).collect();
      Ok(Output::json(&json!({ "created": made, "failed": r["failed"], "error": r["error"] })))
    }
    "start_profile" => {
      let p = profile(s(v, "profile").unwrap_or_default(), scope)?;
      if runs::is_busy(&p.id) {
        return Err(coded("busy", format!("a recipe run is using \"{}\" right now", p.name)));
      }
      let mut started = false;
      if launcher::run_info(&p.id).is_none() {
        let opts = LaunchOpts { headless: v["headless"].as_bool().unwrap_or(false), remote_debugging: false };
        match launcher::launch_opts(&p.id, opts).await {
          Ok(_) => started = true,
          Err(e) if format!("{e}").starts_with("[running]") => {}
          Err(e) => return Err(e),
        }
      }
      wait_running(&p.id).await?;
      let note = if started { format!("\"{}\" is open.", p.name) } else { format!("\"{}\" was already open.", p.name) };
      match s(v, "url") {
        Some(url) => Ok(page_text(&browser("navigate", json!({ "id": p.id, "url": url })).await?, &note)),
        None => Ok(Output::text(note)),
      }
    }
    "stop_profile" => {
      let p = profile(s(v, "profile").unwrap_or_default(), scope)?;
      if launcher::run_info(&p.id).is_none() {
        return Ok(Output::text(format!("\"{}\" is not open.", p.name)));
      }
      if runs::is_busy(&p.id) {
        return Err(coded("busy", format!("a recipe run is using \"{}\"; it closes the profile itself", p.name)));
      }
      if launcher::close_and_wait(&p.id, 60).await? {
        Ok(Output::text(format!("\"{}\" is closed.", p.name)))
      } else {
        Ok(Output::text(format!("\"{}\" is still closing (its data is being put away); wait a little before using it again.", p.name)))
      }
    }
    "browser_tabs" => {
      let p = running(&v["profile"], scope)?;
      let r = browser("tabs", json!({ "id": p.id, "action": s(v, "action").unwrap_or("list"), "index": v["index"], "url": v["url"] })).await?;
      if r.get("snapshot").is_some() {
        Ok(page_text(&r, ""))
      } else {
        Ok(Output::json(&r))
      }
    }
    "browser_navigate" => {
      let p = running(&v["profile"], scope)?;
      let action = s(v, "action").unwrap_or("go");
      if action == "go" && s(v, "url").is_none() {
        return Err(coded("bad_request", "url is required to go somewhere"));
      }
      Ok(page_text(&browser("navigate", json!({ "id": p.id, "url": v["url"], "action": action, "snapshot": v["snapshot"] })).await?, ""))
    }
    "browser_snapshot" => {
      let p = running(&v["profile"], scope)?;
      Ok(page_text(&browser("snapshot", json!({ "id": p.id })).await?, ""))
    }
    "browser_click" => {
      let p = running(&v["profile"], scope)?;
      let r = browser("click", json!({ "id": p.id, "ref": v["ref"], "double": v["double_click"], "button": v["button"], "snapshot": v["snapshot"] })).await?;
      Ok(page_text(&r, "Clicked."))
    }
    "browser_type" => {
      let p = running(&v["profile"], scope)?;
      let text = fill_totp(v["text"].as_str().unwrap_or_default(), &p)?;
      let r = browser("type", json!({ "id": p.id, "ref": v["ref"], "text": text, "submit": v["submit"], "slowly": v["slowly"], "snapshot": v["snapshot"] })).await?;
      Ok(page_text(&r, "Typed."))
    }
    "browser_select_option" => {
      let p = running(&v["profile"], scope)?;
      Ok(page_text(&browser("select", json!({ "id": p.id, "ref": v["ref"], "values": v["values"], "snapshot": v["snapshot"] })).await?, "Selected."))
    }
    "browser_hover" => {
      let p = running(&v["profile"], scope)?;
      Ok(page_text(&browser("hover", json!({ "id": p.id, "ref": v["ref"], "snapshot": v["snapshot"] })).await?, ""))
    }
    "browser_press_key" => {
      let p = running(&v["profile"], scope)?;
      Ok(page_text(&browser("press", json!({ "id": p.id, "key": v["key"], "snapshot": v["snapshot"] })).await?, "Pressed."))
    }
    "browser_scroll" => {
      let p = running(&v["profile"], scope)?;
      Ok(page_text(&browser("scroll", json!({ "id": p.id, "direction": s(v, "direction").unwrap_or("down"), "pages": v["pages"], "snapshot": v["snapshot"] })).await?, ""))
    }
    "browser_wait" => {
      let p = running(&v["profile"], scope)?;
      Ok(page_text(&browser("wait", json!({ "id": p.id, "text": v["text"], "textGone": v["text_gone"], "seconds": v["seconds"], "snapshot": v["snapshot"] })).await?, ""))
    }
    "browser_screenshot" => {
      let p = running(&v["profile"], scope)?;
      let r = browser("screenshot", json!({ "id": p.id, "fullPage": v["full_page"], "ref": v["ref"] })).await?;
      Ok(Output {
        content: vec![
          json!({ "type": "text", "text": format!("Screenshot of {} ({})", r["title"].as_str().unwrap_or(""), r["url"].as_str().unwrap_or("")) }),
          json!({ "type": "image", "data": r["data"], "mimeType": r["mimeType"] }),
        ],
        ..Default::default()
      })
    }
    "browser_get_text" => {
      let p = running(&v["profile"], scope)?;
      let r = browser("getText", json!({ "id": p.id, "ref": v["ref"] })).await?;
      Ok(Output::text(format!("Page: {} ({})\n{}", r["title"].as_str().unwrap_or(""), r["url"].as_str().unwrap_or(""), r["text"].as_str().unwrap_or(""))))
    }
    "request_takeover" => {
      let p = running(&v["profile"], scope)?;
      let reason = s(v, "reason").unwrap_or_default().to_string();
      let t = handoff::TakeOver { by: "agent".into(), source: scope.source.clone(), reason, chat: scope.chat.clone() };
      let h = handoff::take_over(&p.id, t).await?;
      if scope.chat.is_some() {
        let mut out = Output::text(format!("Asked the user to take over \"{}\"; its window is in front of them. Waiting for them to give it back.", p.name));
        out.hold = Some(h.for_engine());
        return Ok(out);
      }
      Ok(Output::text(format!(
        "The user was asked to take over \"{}\" and its window is in front of them. Browser actions on it are refused until they give it back (list_profiles shows \"userControl\": false again); their note, if any, comes with your next call on it.",
        p.name
      )))
    }
    "list_recipes" => {
      let items: Vec<Value> = recipes::list()
        .iter()
        .map(|r| {
          json!({
            "id": r.id,
            "name": r.name,
            "description": r.description,
            "steps": r.steps.len(),
            "variables": r.variables.iter().map(|x| json!({ "name": x.name, "description": x.description, "hasDefault": !x.value.is_empty() })).collect::<Vec<_>>(),
          })
        })
        .collect();
      Ok(Output::json(&json!({ "recipes": items })))
    }
    "run_recipe" => {
      let recipe = recipes::find(s(v, "recipe").unwrap_or_default())?;
      let mut profile_ids = Vec::new();
      for key in names(&v["profiles"]) {
        profile_ids.push(profile(&key, scope)?.id);
      }
      let mut group_ids = Vec::new();
      for g in names(&v["groups"]) {
        let lower = g.to_lowercase();
        let id = STORE.read().library.groups.iter().find(|x| x.id == g || x.name.to_lowercase() == lower).map(|x| x.id.clone());
        group_ids.push(id.ok_or_else(|| coded("not_found", format!("no group \"{g}\"")))?);
      }
      if profile_ids.is_empty() && group_ids.is_empty() {
        return Err(coded("bad_request", "name the profiles or groups to run on"));
      }
      // A task held to some profiles runs only on those, groups included.
      if let Some(allowed) = &scope.profiles {
        let outside: Vec<String> = runs::targets(&[], &group_ids, &[]).into_iter().filter(|p| !allowed.contains(&p.id)).map(|p| p.name).collect();
        if !outside.is_empty() {
          return Err(coded("forbidden", format!("the groups take in profiles this task may not use: {}", outside.join(", "))));
        }
      }
      let mut vars = Map::new();
      if let Some(o) = v["vars"].as_object() {
        for (k, x) in o {
          vars.insert(k.clone(), json!(x.as_str().map(str::to_string).unwrap_or_else(|| x.to_string())));
        }
      }
      let req = runs::RunRequest {
        recipe_id: recipe.id.clone(),
        profile_ids,
        group_ids,
        vars,
        headless: true,
        source: scope.source.clone(),
        ..Default::default()
      };
      // The app's agent cancels it when the user presses Stop (agent::host);
      // the lock makes a Stop that comes while it starts see it.
      let id = {
        let mut started = scope.started.lock();
        if started.stopped {
          return Err(coded("cancelled", "the agent was stopped"));
        }
        let id = runs::start(req)?;
        started.runs.push(id.clone());
        id
      };
      let wait = v["wait_seconds"].as_u64().unwrap_or(300).min(1800);
      let end = std::time::Instant::now() + Duration::from_secs(wait);
      let mut r = runs::get(&id)?;
      while r.state == "running" && std::time::Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(500)).await;
        r = runs::get(&id)?;
      }
      Ok(Output::json(&run_summary(&r)))
    }
    "get_run" => Ok(Output::json(&run_summary(&runs::get(s(v, "run").unwrap_or_default())?))),
    "list_tables" => {
      let items: Vec<Value> = tables::list().iter().map(|t| json!({ "id": t.id, "name": t.name, "columns": t.columns, "rows": t.rows })).collect();
      Ok(Output::json(&json!({ "tables": items })))
    }
    "read_table" => {
      let table = s(v, "table").unwrap_or_default();
      let id = tables::list().into_iter().find(|t| t.id == table || t.name.eq_ignore_ascii_case(table)).map(|t| t.id).ok_or_else(|| coded("not_found", format!("no table \"{table}\"")))?;
      let page = tables::rows(&id, v["offset"].as_u64().unwrap_or(0) as usize, v["limit"].as_u64().unwrap_or(100).min(1000) as usize, s(v, "search").unwrap_or(""))?;
      let rows: Vec<Value> = page.rows.into_iter().map(|(_, r)| Value::Object(r)).collect();
      Ok(Output::json(&json!({ "table": page.table.name, "columns": page.table.columns, "total": page.total, "rows": rows })))
    }
    "save_rows" => {
      let table = s(v, "table").unwrap_or_default();
      let rows: Vec<tables::Row> = v["rows"].as_array().into_iter().flatten().filter_map(|r| r.as_object().cloned()).collect();
      if rows.is_empty() {
        return Err(coded("bad_request", "rows: give at least one object"));
      }
      let added = rows.len();
      let t = tables::append(table, rows)?;
      Ok(Output::text(format!("Saved {added} row(s) to the table \"{}\" ({} rows now).", t.name, t.rows)))
    }
    other => Err(coded("not_found", format!("unknown tool {other}"))),
  }
}

/// A run, short enough for a model to read.
fn run_summary(r: &runs::Run) -> Value {
  json!({
    "run": r.id,
    "recipe": r.recipe_name,
    "state": r.state,
    "ok": r.ok,
    "failed": r.failed,
    "rows": r.rows,
    "tables": r.tables,
    "profiles": r.profiles.iter().map(|p| json!({ "profile": p.profile_name, "state": p.state, "error": p.error, "rows": p.rows })).collect::<Vec<_>>(),
  })
}

#[cfg(test)]
mod tests {
  use super::*;

  fn schema(name: &str) -> Value {
    definitions().into_iter().find(|d| d["name"] == name).unwrap()["input_schema"].clone()
  }

  #[test]
  fn inputs_are_checked() {
    let click = schema("browser_click");
    assert!(validate(&click, &json!({ "profile": "A", "ref": "e3" }), "").is_ok());
    assert_eq!(validate(&click, &json!({ "profile": "A" }), "").unwrap_err(), "ref is required");
    assert_eq!(validate(&click, &json!({ "profile": "A", "ref": 3 }), "").unwrap_err(), "ref must be string");
    assert!(validate(&click, &json!({ "profile": "A", "ref": "e3", "button": "side" }), "").unwrap_err().starts_with("button must be one of"));
    assert_eq!(validate(&click, &json!({ "profile": "A", "ref": "e3", "x": 1 }), "").unwrap_err(), "unknown field x");
    let rows = schema("save_rows");
    assert!(validate(&rows, &json!({ "table": "T", "rows": [{ "a": 1 }] }), "").is_ok());
    assert_eq!(validate(&rows, &json!({ "table": "T", "rows": [1] }), "").unwrap_err(), "rows[0] must be object");
    let run = schema("run_recipe");
    assert_eq!(validate(&run, &json!({ "recipe": "R", "vars": { "a": 1 } }), "").unwrap_err(), "a must be string");
    assert!(validate(&run, &json!({ "recipe": "R", "wait_seconds": 2.5 }), "").is_err());
  }

  #[test]
  fn every_tool_has_a_clean_schema() {
    let defs = definitions();
    let mut seen = HashSet::new();
    for d in &defs {
      let name = d["name"].as_str().unwrap();
      assert!(seen.insert(name.to_string()), "{name} twice");
      assert!(name.chars().all(|c| c.is_ascii_lowercase() || c == '_'), "{name}");
      assert!(d["description"].as_str().unwrap().len() > 20, "{name}");
      let props = d["input_schema"]["properties"].as_object().unwrap();
      for r in d["input_schema"]["required"].as_array().unwrap() {
        assert!(props.contains_key(r.as_str().unwrap()), "{name}: {r}");
      }
    }
    assert_eq!(mcp_definitions().len(), defs.len());
    let agent = agent_definitions();
    assert_eq!(agent.len(), defs.len() + 1);
    assert!(agent.iter().any(|d| d["name"] == "ask_user"), "the app's agent can ask its user");
    assert!(!defs.iter().any(|d| d["name"] == "ask_user"), "MCP clients ask in their own chat");
    let ask = &agent.iter().find(|d| d["name"] == "ask_user").unwrap()["input_schema"];
    assert!(validate(ask, &json!({ "question": "Which account?", "choices": ["Work", "Home"], "timeout_minutes": 5 }), "").is_ok());
    assert_eq!(validate(ask, &json!({ "choices": ["a"] }), "").unwrap_err(), "question is required");
    let take = schema("request_takeover");
    assert_eq!(validate(&take, &json!({ "profile": "A" }), "").unwrap_err(), "reason is required");
  }

  #[test]
  fn a_profile_the_user_took_over_waits_for_the_agent_and_is_refused_to_mcp() {
    let id = format!("held-{}", crate::profiles::new_id());
    STORE.write().profiles.insert(id.clone(), Profile { id: id.clone(), name: "Held Shop".into(), ..Default::default() });
    handoff::hold_for_tests(handoff::Hold {
      id: "h-test".into(),
      profile_id: id.clone(),
      profile_name: "Held Shop".into(),
      by: "user".into(),
      source: "user".into(),
      reason: "captcha".into(),
      since: Utc::now(),
      chat_id: None,
      chats: vec![],
      waiting: false,
    });
    let run = |name: &str, input: Value, scope: Scope| tauri::async_runtime::block_on(call(name, input, &scope));
    let mcp = Scope { source: "mcp".into(), ..Default::default() };
    let out = run("browser_click", json!({ "profile": "held shop", "ref": "e1" }), mcp.clone());
    assert!(out.is_error && out.hold.is_none());
    let text = out.content[0]["text"].as_str().unwrap();
    assert!(text.contains("The user has taken control of \"Held Shop\" (captcha)") && text.contains("refused"), "{text}");
    assert!(run("run_recipe", json!({ "recipe": "x", "profiles": [id.clone()] }), mcp.clone()).content[0]["text"].as_str().unwrap().contains("taken control"));

    // The app's agent gets the hold to wait on, and hears when it ends.
    let agent = Scope { source: "agent".into(), chat: Some("chat-test".into()), ..Default::default() };
    let out = run("browser_snapshot", json!({ "profile": id.clone() }), agent.clone());
    assert!(out.is_error);
    assert_eq!(out.hold.as_ref().map(|h| h["id"].clone()), Some(json!("h-test")));
    assert_eq!(out.to_value()["hold"]["profileId"], json!(id));
    assert_eq!(handoff::held(&id).unwrap().chats, vec!["chat-test"]);

    // request_takeover is not held back (it would only join the take-over); list_profiles tells.
    let asked = run("request_takeover", json!({ "profile": id.clone(), "reason": "log in" }), agent.clone());
    assert!(asked.content[0]["text"].as_str().unwrap().contains("is not running"), "{:?}", asked.content);
    let listed: Value = serde_json::from_str(run("list_profiles", json!({ "search": "held shop" }), mcp.clone()).content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(listed["profiles"][0]["userControl"], true);

    handoff::release_for_tests(&id);
    let out = run("browser_click", json!({ "profile": id.clone(), "ref": "e1" }), mcp);
    assert!(out.content[0]["text"].as_str().unwrap().contains("is not running"), "back to the usual checks");
    STORE.write().profiles.remove(&id);
  }

  #[test]
  fn totp_is_filled_in() {
    let mut p = Profile { name: "A".into(), ..Default::default() };
    assert_eq!(fill_totp("no code", &p).unwrap(), "no code");
    assert!(fill_totp("{{totp}}", &p).is_err());
    p.totp.push(crate::profiles::model::TotpEntry {
      id: "t".into(),
      label: "Google".into(),
      issuer: String::new(),
      secret: "JBSWY3DPEHPK3PXP".into(),
      algorithm: "SHA1".into(),
      digits: 6,
      period: 30,
    });
    let code = fill_totp("{{ totp }}", &p).unwrap();
    assert!(code.len() == 6 && code.chars().all(|c| c.is_ascii_digit()));
    assert_eq!(fill_totp("x{{totp:google}}y", &p).unwrap().len(), 8);
    assert!(fill_totp("{{totp:github}}", &p).is_err());
  }
}
