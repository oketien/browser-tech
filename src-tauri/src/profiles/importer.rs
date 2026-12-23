//! New profiles from elsewhere (34): a browser profile on this machine
//! (Chrome, Edge, Brave, Chromium, Firefox) with its cookies, bookmarks and
//! saved passwords, or a list another antidetect tool exported (CSV, TSV,
//! TXT, JSON). The engine reads them (transfer.ts); the cookies and bookmarks
//! wait in the new profile's data folder until its first launch adds them.
//! Saved passwords never pass through here: the engine (logins.ts) reads them
//! and writes them straight into the new profile's browser files, encrypted
//! the way that browser keeps them, and answers with counts.

use std::time::Duration;

use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Value};

use super::library::Group;
use super::{
  coded, create, data_dir, get, key_of, log_history, mutate_library, profile_dir, queue_import, seal_data, unseal_data, CreateInput, ProfileSettings, ProxySettings,
  ENGINES,
};
use crate::engine;

/// Browser profiles found on this machine.
pub async fn sources() -> Result<Value> {
  engine::get().call("transfer.sources", json!({}), Duration::from_secs(30)).await.map_err(|e| anyhow::anyhow!(e))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BrowserImport {
  pub keys: Vec<String>,
  /// auto (by the source's family), camouwolf or camoucat.
  pub engine: String,
  pub cookies: bool,
  pub bookmarks: bool,
  /// Saved passwords (logins).
  pub logins: bool,
  pub group_id: Option<String>,
  pub tags: Vec<String>,
}

fn browser_label(b: &str) -> &str {
  match b {
    "chrome" => "Chrome",
    "edge" => "Edge",
    "brave" => "Brave",
    "chromium" => "Chromium",
    "firefox" => "Firefox",
    _ => b,
  }
}

fn engine_for(choice: &str, auto: &str) -> String {
  if ENGINES.contains(&choice) {
    choice.to_string()
  } else {
    auto.to_string()
  }
}

/// One new profile per browser profile picked.
pub async fn from_browsers(input: BrowserImport) -> Result<Value> {
  let all = sources().await?;
  let list = all.as_array().cloned().unwrap_or_default();
  let mut results = Vec::new();
  for key in input.keys.iter().take(100) {
    let Some(src) = list.iter().find(|s| s["key"] == json!(key)) else {
      results.push(json!({ "key": key, "error": "not_found" }));
      continue;
    };
    let browser = src["browser"].as_str().unwrap_or("");
    let label = format!("{} – {}", browser_label(browser), src["name"].as_str().unwrap_or(""));
    let params = json!({ "key": key, "cookies": input.cookies, "bookmarks": input.bookmarks });
    // macOS asks for keychain access here: give the user time.
    let harvest = match engine::get().call("transfer.readSource", params, Duration::from_secs(180)).await {
      Ok(v) => v,
      Err(e) => {
        results.push(json!({ "key": key, "name": label, "error": e }));
        continue;
      }
    };
    let auto = if src["family"] == "firefox" { "camoucat" } else { "camouwolf" };
    let settings = ProfileSettings {
      name: label.clone(),
      engine: engine_for(&input.engine, auto),
      group_id: input.group_id.clone(),
      tags: input.tags.clone(),
      ..Default::default()
    };
    match create_one(settings).await {
      Ok(id) => {
        let (cookies, bookmarks) = queue_import(&id, &harvest).unwrap_or((0, 0));
        let warnings = harvest.get("warnings").cloned().unwrap_or_else(|| json!([]));
        let mut result = json!({ "key": key, "name": label, "id": id, "cookies": cookies, "bookmarks": bookmarks, "warnings": warnings });
        let mut history = json!({ "source": label, "cookies": cookies, "bookmarks": bookmarks, "warnings": warnings });
        if input.logins && src["logins"] == json!(true) {
          let engine_id = get(&id).map(|p| p.engine).unwrap_or_default();
          match import_logins(&id, key, &engine_id).await {
            Ok(r) => {
              // Counts only: the passwords themselves stay in the browser's files.
              result["logins"] = r["imported"].clone();
              result["loginsSkipped"] = r["skipped"].clone();
              result["loginsReasons"] = r["reasons"].clone();
              history["logins"] = r["imported"].clone();
              history["loginsSkipped"] = r["skipped"].clone();
            }
            Err(e) => {
              tracing::warn!(profile = id, "could not import the saved passwords: {e:#}");
              result["loginsError"] = json!(e.to_string());
              history["loginsError"] = json!(e.to_string());
            }
          }
        }
        log_history(&id, "imported_from", history);
        results.push(result);
      }
      Err(e) => results.push(json!({ "key": key, "name": label, "error": e.to_string() })),
    }
  }
  Ok(json!({ "results": results }))
}

/// Saved passwords from a source into a new profile's (closed) browser data,
/// unsealed for the moment when the profile keeps its data encrypted.
/// Returns the engine's counts: {imported, skipped, reasons}.
async fn import_logins(id: &str, key: &str, engine_id: &str) -> Result<Value> {
  let p = get(id)?;
  let secret = key_of(id);
  if profile_dir(id).join("data.sealed").is_file() {
    unseal_data(id, secret.as_ref().ok_or_else(|| coded("locked", "unlock the profile first"))?)?;
  }
  let params = json!({ "key": key, "engine": engine_id, "dir": data_dir(id) });
  // macOS asks for keychain access, a Linux keyring may ask to be unlocked: give the user time.
  let reply = engine::get().call_coded("logins.importSource", params, Duration::from_secs(240)).await;
  if let (true, Some(k)) = (p.lock.as_ref().is_some_and(|l| l.encrypt_data), secret) {
    seal_data(id, &k)?;
  }
  reply.map_err(|(code, message)| coded(&code, message))
}

async fn create_one(settings: ProfileSettings) -> Result<String> {
  let input = CreateInput { settings: settings.clone(), count: 1, ..Default::default() };
  match create(input).await {
    Ok(r) if !r.ids.is_empty() => Ok(r.ids[0].clone()),
    Ok(r) => Err(anyhow::anyhow!(r.error.unwrap_or_else(|| "not created".into()))),
    // An OS the engine cannot claim (Camouwolf): let it pick one it can.
    Err(e) if e.to_string().contains("cannot claim") && settings.os != "auto" => {
      let s = ProfileSettings { os: "auto".into(), ..settings };
      let r = create(CreateInput { settings: s, count: 1, ..Default::default() }).await?;
      r.ids.first().cloned().ok_or_else(|| anyhow::anyhow!("not created"))
    }
    Err(e) => Err(e),
  }
}

/* ------------------------------------------------------------ files from other tools */

/// The rows of a file, without cookie values, for the window to preview.
pub async fn preview_file(path: &str) -> Result<Value> {
  let parsed = parse_file(path).await?;
  let rows: Vec<Value> = parsed["rows"]
    .as_array()
    .map(|rows| {
      rows
        .iter()
        .map(|r| {
          json!({
            "row": r["row"],
            "name": r["name"],
            "proxy": r["proxy"].as_object().map(|p| format!("{}://{}:{}", p["kind"].as_str().unwrap_or(""), p["host"].as_str().unwrap_or(""), p["port"])),
            "cookies": r["cookies"].as_array().map_or(0, Vec::len),
            "group": r["group"],
            "tags": r["tags"],
            "os": r["os"],
            "engine": r["engine"],
            "problems": r["problems"],
          })
        })
        .collect()
    })
    .unwrap_or_default();
  Ok(json!({ "rows": rows, "total": parsed["total"] }))
}

async fn parse_file(path: &str) -> Result<Value> {
  engine::get()
    .call_coded("transfer.parseProfiles", json!({ "path": path }), Duration::from_secs(120))
    .await
    .map_err(|(code, message)| anyhow::anyhow!("[{code}] {message}"))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FileImport {
  pub path: String,
  /// auto (by each row's user agent), camouwolf or camoucat.
  pub engine: String,
  /// Every profile into this group; none: each row's own group (made if new).
  pub group_id: Option<String>,
  pub tags: Vec<String>,
}

/// A group by name, made when there is none.
fn group_named(name: &str) -> Result<String> {
  mutate_library(|lib, _| {
    if let Some(g) = lib.groups.iter().find(|g| g.team.is_none() && g.name.eq_ignore_ascii_case(name)) {
      return Ok((g.id.clone(), Vec::new()));
    }
    let g = Group {
      id: super::fresh_id(),
      name: name.to_string(),
      color: super::library::PALETTE[lib.groups.len() % super::library::PALETTE.len()].into(),
      order: lib.next_order(),
      ..Default::default()
    };
    let id = g.id.clone();
    lib.groups.push(g);
    Ok((id, Vec::new()))
  })
}

pub async fn from_file(input: FileImport) -> Result<Value> {
  let parsed = parse_file(&input.path).await?;
  let rows = parsed["rows"].as_array().cloned().unwrap_or_default();
  let mut ids = Vec::new();
  let mut failed = Vec::new();
  for (i, r) in rows.iter().enumerate() {
    // A proxy that could not be read must not become "no proxy": the
    // profile would browse from this machine's own address.
    if r["problems"].as_array().is_some_and(|p| p.iter().any(|x| x == "proxy")) {
      failed.push(json!({ "row": r["row"], "error": "proxy" }));
      continue;
    }
    let group_id = match (&input.group_id, r["group"].as_str().filter(|s| !s.is_empty())) {
      (Some(g), _) => Some(g.clone()),
      (None, Some(name)) => group_named(name).ok(),
      _ => None,
    };
    let mut tags = input.tags.clone();
    tags.extend(r["tags"].as_array().into_iter().flatten().filter_map(|t| t.as_str().map(str::to_string)));
    let proxy = r["proxy"].as_object().map_or_else(
      || ProxySettings { kind: "none".into(), ..Default::default() },
      |p| ProxySettings {
        kind: p["kind"].as_str().unwrap_or("http").into(),
        host: p["host"].as_str().unwrap_or("").into(),
        port: p["port"].as_u64().unwrap_or(0).min(65535) as u16,
        username: p["username"].as_str().unwrap_or("").into(),
        password: p["password"].as_str().unwrap_or("").into(),
        ..Default::default()
      },
    );
    let name = r["name"].as_str().filter(|s| !s.is_empty()).map_or_else(|| format!("Imported {}", i + 1), str::to_string);
    let settings = ProfileSettings {
      name,
      engine: engine_for(&input.engine, r["engine"].as_str().unwrap_or("camouwolf")),
      os: r["os"].as_str().filter(|s| !s.is_empty()).unwrap_or("auto").into(),
      group_id,
      tags,
      notes: r["notes"].as_str().unwrap_or("").into(),
      proxy,
      start_urls: r["startUrls"].as_array().into_iter().flatten().filter_map(|u| u.as_str().map(str::to_string)).collect(),
      ..Default::default()
    };
    match create_one(settings).await {
      Ok(id) => {
        let cookies = r["cookies"].as_array().map_or(0, Vec::len);
        if cookies > 0 {
          if let Err(e) = queue_import(&id, &json!({ "cookies": r["cookies"] })) {
            tracing::warn!(profile = id, "could not queue the imported cookies: {e:#}");
          }
        }
        log_history(&id, "imported_from", json!({ "source": input.path.rsplit(['/', '\\']).next().unwrap_or(""), "cookies": cookies, "bookmarks": 0 }));
        ids.push(id);
      }
      Err(e) => failed.push(json!({ "row": r["row"], "error": e.to_string() })),
    }
  }
  Ok(json!({ "ids": ids, "failed": failed, "total": parsed["total"] }))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn browser_import_reads_the_saved_passwords_choice() {
    let picked: BrowserImport = serde_json::from_value(json!({ "keys": ["k"], "engine": "auto", "cookies": true, "logins": true })).unwrap();
    assert!(picked.logins && picked.cookies && !picked.bookmarks);
    // A caller that does not send the choice (an older window) imports no passwords.
    let older: BrowserImport = serde_json::from_value(json!({ "keys": ["k"], "cookies": true, "bookmarks": true })).unwrap();
    assert!(!older.logins);
  }
}
