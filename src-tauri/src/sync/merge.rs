//! Merging two edits of the same thing made since the last sync.
//!
//! Three-way, field by field: what only one side changed is kept; lists of
//! tags or ids take both sides' additions and removals; lists of items with
//! an id merge item by item; run counters add both sides' runs. When both
//! sides set the same field to different values, the newer side wins and the
//! field is reported (the other value stays in the version history).

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// Counters both devices add to: the merge adds both increments.
const COUNTERS: &[&str] = &["openCount", "runSeconds", "trafficRequests", "trafficBytes"];
/// Times where the later one is right.
const LATEST: &[&str] = &["lastOpenedAt", "updatedAt", "lastRunAt", "checkedAt"];

pub struct Merged {
  pub value: Value,
  /// Fields both sides changed differently ("proxy.host").
  pub conflicts: Vec<String>,
}

/// `prefer_local`: which side wins a real conflict.
pub fn merge3(base: Option<&Value>, local: &Value, remote: &Value, prefer_local: bool) -> Merged {
  let mut conflicts = Vec::new();
  let value = merge_value(base, Some(local), Some(remote), prefer_local, "", &mut conflicts).unwrap_or(Value::Null);
  Merged { value, conflicts }
}

fn merge_value(base: Option<&Value>, local: Option<&Value>, remote: Option<&Value>, prefer_local: bool, path: &str, out: &mut Vec<String>) -> Option<Value> {
  if local == remote {
    return local.cloned();
  }
  if base == local {
    return remote.cloned();
  }
  if base == remote {
    return local.cloned();
  }
  let key = path.rsplit('.').next().unwrap_or("");
  match (local, remote) {
    (Some(Value::Object(l)), Some(Value::Object(r))) => {
      let b = base.and_then(Value::as_object);
      return Some(Value::Object(merge_maps(b, l, r, prefer_local, path, out)));
    }
    (Some(Value::Array(l)), Some(Value::Array(r))) => {
      let b = base.and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
      if let Some(merged) = merge_arrays(b, l, r, prefer_local, path, out) {
        return Some(Value::Array(merged));
      }
    }
    (Some(Value::Number(l)), Some(Value::Number(r))) if COUNTERS.contains(&key) => {
      let b = base.and_then(Value::as_f64).unwrap_or(0.0);
      let sum = l.as_f64().unwrap_or(0.0) + r.as_f64().unwrap_or(0.0) - b;
      return Some(if sum.fract() == 0.0 && sum >= 0.0 { Value::from(sum as u64) } else { Value::from(sum.max(0.0)) });
    }
    (Some(Value::String(l)), Some(Value::String(r))) if LATEST.contains(&key) => {
      return Some(Value::String(if l >= r { l.clone() } else { r.clone() }));
    }
    _ => {}
  }
  out.push(path.trim_start_matches('.').to_string());
  if prefer_local { local.cloned() } else { remote.cloned() }
}

fn merge_maps(base: Option<&Map<String, Value>>, l: &Map<String, Value>, r: &Map<String, Value>, prefer_local: bool, path: &str, out: &mut Vec<String>) -> Map<String, Value> {
  let mut keys: Vec<&String> = r.keys().collect();
  for k in l.keys() {
    if !r.contains_key(k) {
      keys.push(k);
    }
  }
  if let Some(b) = base {
    for k in b.keys() {
      if !keys.contains(&k) {
        keys.push(k);
      }
    }
  }
  let mut m = Map::new();
  for k in keys {
    let sub = format!("{path}.{k}");
    if let Some(v) = merge_value(base.and_then(|b| b.get(k)), l.get(k), r.get(k), prefer_local, &sub, out) {
      m.insert(k.clone(), v);
    }
  }
  m
}

fn id_of(v: &Value) -> Option<&str> {
  v.get("id").and_then(Value::as_str).or_else(|| v.get("name").and_then(Value::as_str))
}

/// Lists of plain values merge as sets; lists of items with an id item by
/// item. Anything else is not merged here (None).
fn merge_arrays(b: &[Value], l: &[Value], r: &[Value], prefer_local: bool, path: &str, out: &mut Vec<String>) -> Option<Vec<Value>> {
  let all = || b.iter().chain(l).chain(r);
  if all().all(|v| !v.is_object() && !v.is_array()) {
    let added: Vec<&Value> = l.iter().filter(|v| !b.contains(v)).collect();
    let removed: Vec<&Value> = b.iter().filter(|v| !l.contains(v)).collect();
    let mut res: Vec<Value> = r.iter().filter(|v| !removed.contains(v)).cloned().collect();
    for a in added {
      if !res.contains(a) {
        res.push(a.clone());
      }
    }
    return Some(res);
  }
  if all().all(|v| id_of(v).is_some()) {
    let find = |list: &[Value], id: &str| list.iter().find(|v| id_of(v) == Some(id)).cloned();
    let mut ids: Vec<String> = r.iter().filter_map(|v| id_of(v).map(str::to_string)).collect();
    for v in l {
      let id = id_of(v).unwrap_or("").to_string();
      if !ids.contains(&id) {
        ids.push(id);
      }
    }
    let mut res = Vec::new();
    for id in ids {
      let (bv, lv, rv) = (find(b, &id), find(l, &id), find(r, &id));
      if let Some(v) = merge_value(bv.as_ref(), lv.as_ref(), rv.as_ref(), prefer_local, &format!("{path}[{id}]"), out) {
        res.push(v);
      }
    }
    return Some(res);
  }
  None
}

/// Keys sorted at every level, so equal values give equal text.
pub fn canonical(v: &Value) -> Value {
  match v {
    Value::Object(m) => {
      let mut keys: Vec<&String> = m.keys().collect();
      keys.sort();
      let mut out = Map::new();
      for k in keys {
        out.insert(k.clone(), canonical(&m[k]));
      }
      Value::Object(out)
    }
    Value::Array(a) => Value::Array(a.iter().map(canonical).collect()),
    other => other.clone(),
  }
}

pub fn hash(v: &Value) -> String {
  data_encoding::HEXLOWER.encode(&Sha256::digest(canonical(v).to_string().as_bytes()))[..32].to_string()
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  #[test]
  fn each_side_keeps_its_own_changes() {
    let base = json!({ "name": "A", "proxy": { "host": "1.1.1.1", "port": 80 }, "tags": ["x", "y"], "notes": "" });
    let local = json!({ "name": "A2", "proxy": { "host": "1.1.1.1", "port": 81 }, "tags": ["x", "y", "local"], "notes": "" });
    let remote = json!({ "name": "A", "proxy": { "host": "2.2.2.2", "port": 80 }, "tags": ["y", "remote"], "notes": "hi" });
    let m = merge3(Some(&base), &local, &remote, false);
    assert!(m.conflicts.is_empty(), "{:?}", m.conflicts);
    assert_eq!(m.value, json!({ "name": "A2", "proxy": { "host": "2.2.2.2", "port": 81 }, "tags": ["y", "remote", "local"], "notes": "hi" }));
  }

  #[test]
  fn same_field_both_sides_reports_and_picks() {
    let base = json!({ "name": "A", "openCount": 10, "runSeconds": 100, "lastOpenedAt": "2026-12-01T00:00:00Z" });
    let local = json!({ "name": "Local", "openCount": 12, "runSeconds": 130, "lastOpenedAt": "2026-12-03T00:00:00Z" });
    let remote = json!({ "name": "Remote", "openCount": 11, "runSeconds": 150, "lastOpenedAt": "2026-12-02T00:00:00Z" });
    let m = merge3(Some(&base), &local, &remote, false);
    assert_eq!(m.conflicts, vec!["name"]);
    assert_eq!(m.value["name"], "Remote");
    assert_eq!(m.value["openCount"], 13, "both sides' runs");
    assert_eq!(m.value["runSeconds"], 180);
    assert_eq!(m.value["lastOpenedAt"], "2026-12-03T00:00:00Z");
    assert_eq!(merge3(Some(&base), &local, &remote, true).value["name"], "Local");
  }

  #[test]
  fn lists_of_items_merge_by_id() {
    let base = json!({ "groups": [{ "id": "g1", "name": "One" }, { "id": "g2", "name": "Two" }] });
    let local = json!({ "groups": [{ "id": "g1", "name": "Uno" }, { "id": "g2", "name": "Two" }, { "id": "g3", "name": "New" }] });
    let remote = json!({ "groups": [{ "id": "g1", "name": "One" }] });
    let m = merge3(Some(&base), &local, &remote, false);
    assert_eq!(m.value["groups"], json!([{ "id": "g1", "name": "Uno" }, { "id": "g3", "name": "New" }]), "g2 removed remotely, g3 added locally");
    assert!(m.conflicts.is_empty());
  }

  #[test]
  fn no_base_and_hashes() {
    let m = merge3(None, &json!({ "a": 1, "b": 2 }), &json!({ "a": 1, "b": 3, "c": 4 }), true);
    assert_eq!(m.value, json!({ "a": 1, "b": 2, "c": 4 }));
    assert_eq!(m.conflicts, vec!["b"]);
    assert_eq!(hash(&json!({ "a": 1, "b": [1, { "y": 1, "x": 2 }] })), hash(&json!({ "b": [1, { "x": 2, "y": 1 }], "a": 1 })));
    assert_ne!(hash(&json!({ "a": 1 })), hash(&json!({ "a": 2 })));
  }
}
