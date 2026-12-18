//! Cookies and site storage of a profile (group G). The engine reads and
//! writes them; this side picks where: the running browser when the profile
//! is open, its data folder when it is closed (decrypted for the call and
//! encrypted again after, held busy so it cannot open meanwhile).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use serde::Deserialize;
use serde_json::{json, Value};

use super::launcher::run_info;
use super::*;
use crate::engine;

const CALL: Duration = Duration::from_secs(120);

/// One call at a time on a closed profile's folder: the next waits instead of failing as busy.
static FOLDER_LOCKS: Lazy<parking_lot::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = Lazy::new(Default::default);

fn folder_lock(id: &str) -> Arc<tokio::sync::Mutex<()>> {
  FOLDER_LOCKS.lock().entry(id.to_string()).or_default().clone()
}

fn engine_error((code, message): (String, String)) -> anyhow::Error {
  if code == "error" {
    anyhow!(message)
  } else {
    coded(&code, message)
  }
}

/// Whether the browser is up and answering (not starting or closing).
fn live(id: &str) -> Option<bool> {
  run_info(id).map(|r| r.state == "running" || r.state == "unresponsive")
}

/// Calls the engine on a profile's data, wherever it is now.
pub(crate) async fn on_data(id: &str, method: &str, mut params: Value) -> Result<Value> {
  check_id(id)?;
  let p = get(id)?;
  require_unlocked(&p)?;
  if !params.is_object() {
    params = json!({});
  }
  params["id"] = json!(id);
  params["engine"] = json!(p.engine);
  params["dir"] = json!(data_dir(id));
  match live(id) {
    Some(true) => return engine::get().call_coded(method, params, CALL).await.map_err(engine_error),
    Some(false) => return Err(coded("busy", format!("“{}” is starting or closing", p.name))),
    None => {}
  }
  let lock = folder_lock(id);
  let _turn = lock.lock().await;
  let _busy = BusyGuard::take(&[id.to_string()])?;
  // It may have started opening between the check and the claim.
  if run_info(id).is_some() {
    return Err(coded("busy", format!("“{}” is starting", p.name)));
  }
  let sealed = profile_dir(id).join("data.sealed").is_file();
  let key = key_of(id);
  if sealed {
    let (i, k) = (id.to_string(), key.clone().ok_or_else(|| coded("locked", "unlock the profile first"))?);
    tokio::task::spawn_blocking(move || unseal_data(&i, &k)).await??;
  }
  let result = engine::get().call_coded(method, params, CALL).await.map_err(engine_error);
  if sealed {
    let (i, k) = (id.to_string(), key.expect("checked above"));
    tokio::task::spawn_blocking(move || seal_data(&i, &k)).await??;
  }
  result
}

/// Calls the engine on a running profile only (what needs the browser).
async fn on_browser(id: &str, method: &str, mut params: Value) -> Result<Value> {
  check_id(id)?;
  let p = get(id)?;
  if live(id) != Some(true) {
    return Err(coded("not_running", format!("open “{}” to change its site data", p.name)));
  }
  if !params.is_object() {
    params = json!({});
  }
  params["id"] = json!(id);
  engine::get().call_coded(method, params, CALL).await.map_err(engine_error)
}

/* ------------------------------------------------------------ cookies */

pub async fn cookies_list(id: &str, expired: bool) -> Result<Value> {
  on_data(id, "cookies.list", json!({ "expired": expired })).await
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CookieWrite {
  pub set: Vec<Value>,
  pub remove: Vec<Value>,
  /// "all", "expired", or a list of domains.
  pub clear: Value,
}

pub async fn cookies_write(id: &str, w: CookieWrite) -> Result<Value> {
  let params = json!({ "set": w.set, "remove": w.remove, "clear": w.clear });
  let r = on_data(id, "cookies.write", params).await?;
  log_history(id, "cookies_changed", json!({ "set": r["set"], "removed": r["removed"], "queued": r["queued"] }));
  Ok(r)
}

fn domain_in(cookie_domain: &str, domains: &[String]) -> bool {
  let d = cookie_domain.trim_start_matches('.').to_ascii_lowercase();
  domains.iter().any(|x| {
    let x = x.trim().trim_start_matches('.').to_ascii_lowercase();
    !x.is_empty() && (d == x || d.ends_with(&format!(".{x}")))
  })
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CookieCopy {
  pub from: String,
  pub to: Vec<String>,
  /// Only these domains (with their subdomains); empty: all.
  pub domains: Vec<String>,
  /// Only these cookies ({name, domain, path}); empty: by domains.
  pub cookies: Vec<Value>,
  /// Clear the targets' cookies for the same domains first.
  pub replace: bool,
}

/// Copies cookies to other profiles; each target gets its own result.
pub async fn cookies_copy(c: CookieCopy) -> Result<Value> {
  let listed = cookies_list(&c.from, false).await?;
  let all = listed["cookies"].as_array().cloned().unwrap_or_default();
  let key = |v: &Value| (v["name"].as_str().unwrap_or("").to_string(), v["domain"].as_str().unwrap_or("").to_string(), v["path"].as_str().unwrap_or("/").to_string());
  let wanted: Vec<_> = c.cookies.iter().map(key).collect();
  let picked: Vec<Value> = all
    .into_iter()
    .filter(|v| {
      if !wanted.is_empty() {
        return wanted.contains(&key(v));
      }
      c.domains.is_empty() || domain_in(v["domain"].as_str().unwrap_or(""), &c.domains)
    })
    .map(|mut v| {
      if let Some(o) = v.as_object_mut() {
        o.remove("queued");
      }
      v
    })
    .collect();
  let mut domains: Vec<String> = if c.domains.is_empty() {
    picked.iter().filter_map(|v| v["domain"].as_str()).map(|d| d.trim_start_matches('.').to_string()).collect()
  } else {
    c.domains.clone()
  };
  domains.sort();
  domains.dedup();
  let mut results = Vec::new();
  for to in c.to.iter().filter(|t| **t != c.from) {
    let w = CookieWrite { set: picked.clone(), remove: vec![], clear: if c.replace { json!(domains) } else { Value::Null } };
    match cookies_write(to, w).await {
      Ok(r) => results.push(json!({ "id": to, "ok": true, "set": r["set"], "failed": r["failed"] })),
      Err(e) => results.push(json!({ "id": to, "ok": false, "error": format!("{e:#}") })),
    }
  }
  Ok(json!({ "count": picked.len(), "results": results }))
}

/// The cookie and sign-in summary of each profile (all when `ids` is empty).
pub async fn cookies_check(ids: Vec<String>, soon_days: u32) -> Result<Vec<Value>> {
  let ids: Vec<String> = if ids.is_empty() {
    STORE.read().profiles.values().filter(|p| p.deleted_at.is_none()).map(|p| p.id.clone()).collect()
  } else {
    ids
  };
  let mut out = Vec::new();
  for id in ids {
    let Ok(p) = get(&id) else { continue };
    if is_sealed(&p) {
      out.push(json!({ "id": id, "error": "locked" }));
      continue;
    }
    match on_data(&id, "cookies.check", json!({ "soonDays": soon_days.max(1) })).await {
      Ok(mut v) => {
        v["id"] = json!(id);
        out.push(v);
      }
      Err(e) => out.push(json!({ "id": id, "error": format!("{e:#}") })),
    }
  }
  Ok(out)
}

fn file_name_of(name: &str) -> String {
  let clean: String = name
    .chars()
    .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
    .collect::<String>()
    .trim()
    .trim_matches('.')
    .chars()
    .take(120)
    .collect();
  if clean.is_empty() {
    "profile".into()
  } else {
    clean
  }
}

fn write_private(path: &Path, text: &str) -> Result<()> {
  crate::paths::write_atomic(path, text.as_bytes())?;
  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
  }
  Ok(())
}

async fn format(cookies: &Value, format: &str) -> Result<String> {
  let v = engine::get()
    .call_coded("cookies.format", json!({ "cookies": cookies, "format": format }), CALL)
    .await
    .map_err(engine_error)?;
  Ok(v["text"].as_str().unwrap_or("").to_string())
}

/// Writes cookies to a file the user picked: the given ones, or all of the profile's.
pub async fn cookies_export_file(id: &str, cookies: Option<Vec<Value>>, fmt: &str, path: PathBuf) -> Result<usize> {
  let list = match cookies {
    Some(c) => Value::Array(c),
    None => cookies_list(id, false).await?["cookies"].clone(),
  };
  let n = list.as_array().map_or(0, Vec::len);
  write_private(&path, &format(&list, fmt).await?)?;
  log_history(id, "cookies_exported", json!({ "count": n }));
  Ok(n)
}

/// One file per profile, named after it, in a folder the user picked.
pub async fn cookies_export_many(ids: Vec<String>, fmt: &str, dir: PathBuf) -> Result<Value> {
  if !dir.is_dir() {
    return Err(coded("bad_request", "pick a folder"));
  }
  let ext = if fmt == "netscape" { "txt" } else { "json" };
  let mut written = Vec::new();
  let mut failed = Vec::new();
  let mut used = std::collections::HashSet::new();
  for id in ids {
    let Ok(p) = get(&id) else { continue };
    let mut base = file_name_of(&p.name);
    let mut n = 2;
    while !used.insert(base.to_lowercase()) || dir.join(format!("{base}.{ext}")).exists() {
      base = format!("{} ({n})", file_name_of(&p.name));
      n += 1;
    }
    let file = dir.join(format!("{base}.{ext}"));
    match cookies_export_file(&id, None, fmt, file.clone()).await {
      Ok(count) => written.push(json!({ "id": id, "file": file, "count": count })),
      Err(e) => failed.push(json!({ "id": id, "error": format!("{e:#}") })),
    }
  }
  Ok(json!({ "written": written, "failed": failed }))
}

/* ------------------------------------------------------------ site storage */

pub async fn storage_origins(id: &str) -> Result<Value> {
  // Listing reads files only: a running browser's folder is read as it stands.
  check_id(id)?;
  let p = get(id)?;
  if live(id).is_some() {
    let params = json!({ "id": id, "engine": p.engine, "dir": data_dir(id) });
    return engine::get().call_coded("storage.origins", params, CALL).await.map_err(engine_error);
  }
  on_data(id, "storage.origins", json!({})).await
}

pub async fn storage_local_get(id: &str, origin: &str) -> Result<Value> {
  on_data(id, "storage.localGet", json!({ "origin": origin })).await
}

pub async fn storage_call(id: &str, method: &str, params: Value) -> Result<Value> {
  if !matches!(method, "localSet" | "idbList" | "idbRead" | "idbWrite") {
    return Err(coded("bad_request", format!("unknown action {method}")));
  }
  let r = on_browser(id, &format!("storage.{method}"), params).await?;
  if method == "localSet" || method == "idbWrite" {
    log_history(id, "site_data_changed", json!({ "action": method }));
  }
  Ok(r)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn domains_match_with_subdomains() {
    let d = vec!["example.com".to_string()];
    assert!(domain_in(".example.com", &d));
    assert!(domain_in("www.example.com", &d));
    assert!(!domain_in("badexample.com", &d));
    assert!(!domain_in("example.org", &d));
  }

  #[test]
  fn file_names_are_safe() {
    assert_eq!(file_name_of("Shop 1: a/b"), "Shop 1_ a_b");
    assert_eq!(file_name_of(".."), "profile");
    assert_eq!(file_name_of("  Tài khoản  "), "Tài khoản");
  }
}
