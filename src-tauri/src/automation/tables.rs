//! Data tables: what recipes read off pages lands here, and a table can be
//! the input of a run too (one row of accounts per profile). Each table is a
//! JSON-lines file of rows; an index keeps names, columns and counts.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::Emitter;

use crate::paths;
use crate::profiles::{app, coded, new_id};

pub const TABLES_EVENT: &str = "tables://changed";
/// A table's file stops growing here; older rows are not dropped silently.
const MAX_BYTES: u64 = 256 << 20;
const MAX_COLUMNS: usize = 200;
const MAX_CELL: usize = 100_000;

pub type Row = Map<String, Value>;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TableInfo {
  pub id: String,
  pub name: String,
  pub columns: Vec<String>,
  pub rows: u64,
  pub created_at: Option<DateTime<Utc>>,
  pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Index {
  tables: Vec<TableInfo>,
}

static LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

fn dir() -> PathBuf {
  paths::get().root.join("tables")
}

fn index_file() -> PathBuf {
  dir().join("index.json")
}

fn rows_file(id: &str) -> PathBuf {
  dir().join(format!("{id}.jsonl"))
}

fn load() -> Index {
  std::fs::read(index_file()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn store(ix: &Index) -> Result<()> {
  paths::write_atomic(&index_file(), &serde_json::to_vec_pretty(ix)?)?;
  Ok(())
}

fn emit() {
  if let Some(app) = app() {
    let _ = app.emit(TABLES_EVENT, json!({}));
  }
  crate::sync::changed();
}

fn clean_name(name: &str) -> String {
  name.trim().chars().filter(|c| !c.is_control()).take(100).collect()
}

fn find<'a>(ix: &'a mut Index, key: &str) -> Option<&'a mut TableInfo> {
  let k = key.trim();
  let lower = k.to_lowercase();
  let pos = ix.tables.iter().position(|t| t.id == k).or_else(|| ix.tables.iter().position(|t| t.name.to_lowercase() == lower))?;
  ix.tables.get_mut(pos)
}

fn read_rows(id: &str) -> Vec<Row> {
  let text = std::fs::read_to_string(rows_file(id)).unwrap_or_default();
  text.lines().filter_map(|l| serde_json::from_str::<Row>(l).ok()).collect()
}

fn write_rows(id: &str, rows: &[Row]) -> Result<()> {
  let mut text = String::new();
  for r in rows {
    text.push_str(&serde_json::to_string(r)?);
    text.push('\n');
  }
  paths::write_atomic(&rows_file(id), text.as_bytes())?;
  Ok(())
}

/// A row with every value as text, cut to size.
fn cell(v: &Value) -> Value {
  let s = match v {
    Value::String(s) => s.clone(),
    Value::Null => String::new(),
    other => other.to_string(),
  };
  Value::String(if s.len() > MAX_CELL { s.chars().take(MAX_CELL).collect() } else { s })
}

fn grow_columns(t: &mut TableInfo, rows: &[Row]) {
  let mut have: HashSet<String> = t.columns.iter().cloned().collect();
  for r in rows {
    for k in r.keys() {
      if t.columns.len() < MAX_COLUMNS && have.insert(k.clone()) {
        t.columns.push(k.clone());
      }
    }
  }
}

/* ------------------------------------------------------------ API */

pub fn list() -> Vec<TableInfo> {
  let _g = LOCK.lock();
  load().tables
}

pub fn info(key: &str) -> Result<TableInfo> {
  let _g = LOCK.lock();
  let mut ix = load();
  find(&mut ix, key).cloned().ok_or_else(|| coded("not_found", "no such table"))
}

pub fn create(name: &str, columns: Vec<String>) -> Result<TableInfo> {
  let name = clean_name(name);
  if name.is_empty() {
    return Err(coded("bad_request", "give the table a name"));
  }
  let t = {
    let _g = LOCK.lock();
    let mut ix = load();
    if find(&mut ix, &name).is_some() {
      return Err(coded("exists", format!("there is already a table named \"{name}\"")));
    }
    let now = Utc::now();
    let mut cols: Vec<String> = Vec::new();
    for c in columns.iter().map(|c| c.trim().to_string()).filter(|c| !c.is_empty()) {
      if !cols.contains(&c) && cols.len() < MAX_COLUMNS {
        cols.push(c);
      }
    }
    let t = TableInfo { id: new_id(), name, columns: cols, rows: 0, created_at: Some(now), updated_at: Some(now) };
    write_rows(&t.id, &[])?;
    ix.tables.push(t.clone());
    store(&ix)?;
    t
  };
  emit();
  Ok(t)
}

/// Adds rows to the table with this id or name, making it when no table has the name.
pub fn append(key: &str, rows: Vec<Row>) -> Result<TableInfo> {
  if rows.is_empty() {
    return info(key).or_else(|_| create(key, vec![]));
  }
  let t = {
    let _g = LOCK.lock();
    let mut ix = load();
    if find(&mut ix, key).is_none() {
      let name = clean_name(key);
      if name.is_empty() {
        return Err(coded("bad_request", "give the table a name"));
      }
      let now = Utc::now();
      ix.tables.push(TableInfo { id: new_id(), name, columns: vec![], rows: 0, created_at: Some(now), updated_at: Some(now) });
    }
    let t = find(&mut ix, key).expect("just made");
    let file = rows_file(&t.id);
    if file.metadata().map(|m| m.len()).unwrap_or(0) > MAX_BYTES {
      return Err(coded("full", format!("the table \"{}\" is full (256 MB); export and clear it", t.name)));
    }
    let rows: Vec<Row> = rows.into_iter().map(|r| r.into_iter().map(|(k, v)| (k.trim().chars().take(100).collect(), cell(&v))).collect()).collect();
    grow_columns(t, &rows);
    let mut text = String::new();
    for r in &rows {
      text.push_str(&serde_json::to_string(r)?);
      text.push('\n');
    }
    {
      use std::io::Write;
      std::fs::create_dir_all(dir())?;
      let mut f = paths::open_private(&file, true)?;
      f.write_all(text.as_bytes())?;
    }
    t.rows += rows.len() as u64;
    t.updated_at = Some(Utc::now());
    let out = t.clone();
    store(&ix)?;
    out
  };
  emit();
  Ok(t)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
  pub table: TableInfo,
  /// Rows matching the search, all pages.
  pub total: usize,
  /// (position in the table, row)
  pub rows: Vec<(usize, Row)>,
}

pub fn rows(key: &str, offset: usize, limit: usize, search: &str) -> Result<Page> {
  let _g = LOCK.lock();
  let mut ix = load();
  let t = find(&mut ix, key).cloned().ok_or_else(|| coded("not_found", "no such table"))?;
  let needle = search.trim().to_lowercase();
  let all = read_rows(&t.id);
  let hits: Vec<(usize, Row)> = all
    .into_iter()
    .enumerate()
    .filter(|(_, r)| needle.is_empty() || r.values().any(|v| v.as_str().unwrap_or_default().to_lowercase().contains(&needle)))
    .collect();
  let total = hits.len();
  let rows = hits.into_iter().skip(offset).take(limit.clamp(1, 10_000)).collect();
  Ok(Page { table: t, total, rows })
}

/// Every row, for a run that reads the table.
pub fn all_rows(key: &str) -> Result<Vec<Row>> {
  let _g = LOCK.lock();
  let mut ix = load();
  let t = find(&mut ix, key).cloned().ok_or_else(|| coded("not_found", "no such table"))?;
  Ok(read_rows(&t.id))
}

fn rewrite(key: &str, change: impl FnOnce(&mut TableInfo, &mut Vec<Row>) -> Result<()>) -> Result<TableInfo> {
  let t = {
    let _g = LOCK.lock();
    let mut ix = load();
    let t = find(&mut ix, key).ok_or_else(|| coded("not_found", "no such table"))?;
    let mut rows = read_rows(&t.id);
    change(t, &mut rows)?;
    write_rows(&t.id, &rows)?;
    t.rows = rows.len() as u64;
    t.updated_at = Some(Utc::now());
    let out = t.clone();
    store(&ix)?;
    out
  };
  emit();
  Ok(t)
}

pub fn delete_rows(key: &str, positions: Vec<usize>) -> Result<TableInfo> {
  let gone: HashSet<usize> = positions.into_iter().collect();
  rewrite(key, |_, rows| {
    let mut i = 0;
    rows.retain(|_| {
      let keep = !gone.contains(&i);
      i += 1;
      keep
    });
    Ok(())
  })
}

pub fn add_row(key: &str) -> Result<TableInfo> {
  rewrite(key, |t, rows| {
    rows.push(t.columns.iter().map(|c| (c.clone(), Value::String(String::new()))).collect());
    Ok(())
  })
}

pub fn set_cell(key: &str, position: usize, column: &str, value: &str) -> Result<TableInfo> {
  let column = column.trim().to_string();
  if column.is_empty() {
    return Err(coded("bad_request", "no column"));
  }
  rewrite(key, |t, rows| {
    let row = rows.get_mut(position).ok_or_else(|| coded("not_found", "no such row"))?;
    row.insert(column.clone(), cell(&Value::String(value.to_string())));
    if !t.columns.contains(&column) && t.columns.len() < MAX_COLUMNS {
      t.columns.push(column);
    }
    Ok(())
  })
}

pub fn set_columns(key: &str, columns: Vec<String>) -> Result<TableInfo> {
  rewrite(key, |t, rows| {
    let mut cols: Vec<String> = Vec::new();
    for c in columns.iter().map(|c| c.trim().to_string()).filter(|c| !c.is_empty()) {
      if !cols.contains(&c) && cols.len() < MAX_COLUMNS {
        cols.push(c);
      }
    }
    // A column taken away takes its values with it.
    for r in rows.iter_mut() {
      r.retain(|k, _| cols.contains(k));
    }
    t.columns = cols;
    Ok(())
  })
}

pub fn clear(key: &str) -> Result<TableInfo> {
  rewrite(key, |_, rows| {
    rows.clear();
    Ok(())
  })
}

pub fn rename(key: &str, name: &str) -> Result<TableInfo> {
  let name = clean_name(name);
  if name.is_empty() {
    return Err(coded("bad_request", "give the table a name"));
  }
  let t = {
    let _g = LOCK.lock();
    let mut ix = load();
    let id = find(&mut ix, key).ok_or_else(|| coded("not_found", "no such table"))?.id.clone();
    if ix.tables.iter().any(|t| t.id != id && t.name.to_lowercase() == name.to_lowercase()) {
      return Err(coded("exists", format!("there is already a table named \"{name}\"")));
    }
    let t = find(&mut ix, &id).expect("found above");
    t.name = name;
    t.updated_at = Some(Utc::now());
    let out = t.clone();
    store(&ix)?;
    out
  };
  emit();
  Ok(t)
}

pub fn delete(key: &str) -> Result<()> {
  {
    let _g = LOCK.lock();
    let mut ix = load();
    let id = find(&mut ix, key).ok_or_else(|| coded("not_found", "no such table"))?.id.clone();
    ix.tables.retain(|t| t.id != id);
    store(&ix)?;
    let _ = std::fs::remove_file(rows_file(&id));
  }
  emit();
  Ok(())
}

/* ------------------------------------------------------------ CSV */

/// Splits CSV text into records: quoted fields may hold separators, quotes
/// ("") and line breaks. The separator is whichever of , ; and tab the
/// header line has most of.
pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
  let text = text.strip_prefix('\u{feff}').unwrap_or(text);
  let header = text.lines().next().unwrap_or_default();
  let sep = [',', ';', '\t'].into_iter().max_by_key(|c| header.matches(*c).count()).unwrap_or(',');
  let mut out = Vec::new();
  let mut rec: Vec<String> = Vec::new();
  let mut field = String::new();
  let mut quoted = false;
  let mut chars = text.chars().peekable();
  while let Some(c) = chars.next() {
    if quoted {
      if c == '"' {
        if chars.peek() == Some(&'"') {
          field.push('"');
          chars.next();
        } else {
          quoted = false;
        }
      } else {
        field.push(c);
      }
    } else if c == '"' && field.is_empty() {
      quoted = true;
    } else if c == sep {
      rec.push(std::mem::take(&mut field));
    } else if c == '\n' || c == '\r' {
      if c == '\r' && chars.peek() == Some(&'\n') {
        chars.next();
      }
      rec.push(std::mem::take(&mut field));
      if !(rec.len() == 1 && rec[0].is_empty()) {
        out.push(std::mem::take(&mut rec));
      }
      rec.clear();
    } else {
      field.push(c);
    }
  }
  if !field.is_empty() || !rec.is_empty() {
    rec.push(field);
    out.push(rec);
  }
  out
}

fn csv_field(s: &str) -> String {
  if s.contains([',', '"', '\n', '\r', ';']) || s.starts_with(' ') || s.ends_with(' ') {
    format!("\"{}\"", s.replace('"', "\"\""))
  } else {
    s.to_string()
  }
}

pub fn to_csv(columns: &[String], rows: &[Row]) -> String {
  // The mark tells Excel the text is UTF-8, so Vietnamese shows right.
  let mut out = String::from("\u{feff}");
  out.push_str(&columns.iter().map(|c| csv_field(c)).collect::<Vec<_>>().join(","));
  out.push_str("\r\n");
  for r in rows {
    out.push_str(&columns.iter().map(|c| csv_field(r.get(c).and_then(Value::as_str).unwrap_or_default())).collect::<Vec<_>>().join(","));
    out.push_str("\r\n");
  }
  out
}

/// A new table from a CSV file whose first line names the columns.
pub fn import_csv(path: &Path, name: &str) -> Result<TableInfo> {
  let bytes = std::fs::read(path).with_context(|| format!("could not read {}", path.display()))?;
  if bytes.len() as u64 > MAX_BYTES {
    return Err(coded("too_large", "the file is over 256 MB"));
  }
  let text = String::from_utf8_lossy(&bytes);
  let mut records = parse_csv(&text).into_iter();
  let header: Vec<String> = records.next().ok_or_else(|| coded("bad_request", "the file is empty"))?;
  let mut columns: Vec<String> = Vec::new();
  for (i, h) in header.iter().enumerate() {
    let mut c = h.trim().to_string();
    if c.is_empty() {
      c = format!("column{}", i + 1);
    }
    while columns.contains(&c) {
      c.push('_');
    }
    columns.push(c);
  }
  let rows: Vec<Row> =
    records.map(|r| columns.iter().enumerate().map(|(i, c)| (c.clone(), Value::String(r.get(i).cloned().unwrap_or_default()))).collect()).collect();
  let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("table");
  let mut base = clean_name(if name.trim().is_empty() { stem } else { name });
  {
    let _g = LOCK.lock();
    let mut ix = load();
    let wanted = base.clone();
    let mut n = 2;
    while find(&mut ix, &base).is_some() {
      base = format!("{wanted} ({n})");
      n += 1;
    }
  }
  let t = create(&base, columns)?;
  let count = rows.len();
  let t = if count > 0 { append(&t.id, rows)? } else { t };
  tracing::info!(table = t.id, rows = count, "imported a table from CSV");
  Ok(t)
}

/// Writes the table as CSV, JSON (an array of objects) or JSON lines.
pub fn export(key: &str, path: &Path, format: &str) -> Result<usize> {
  let (t, rows) = {
    let _g = LOCK.lock();
    let mut ix = load();
    let t = find(&mut ix, key).cloned().ok_or_else(|| coded("not_found", "no such table"))?;
    let rows = read_rows(&t.id);
    (t, rows)
  };
  let bytes = match format {
    "json" => serde_json::to_vec_pretty(&rows)?,
    "jsonl" => rows.iter().map(|r| serde_json::to_string(r).unwrap_or_default() + "\n").collect::<String>().into_bytes(),
    _ => to_csv(&t.columns, &rows).into_bytes(),
  };
  std::fs::write(path, bytes).with_context(|| format!("could not write {}", path.display()))?;
  Ok(rows.len())
}

/* ------------------------------------------------------------ sync */

/// Every table's info, for sync (its rows go as tables/<id>.jsonl).
pub fn sync_list() -> Vec<Value> {
  let _g = LOCK.lock();
  load().tables.iter().filter_map(|t| serde_json::to_value(t).ok()).collect()
}

/// Tables from another device; their rows files are already in place.
pub fn sync_apply(upserts: Vec<Value>, removes: &[String]) -> Result<()> {
  {
    let _g = LOCK.lock();
    let mut ix = load();
    crate::sync::local::merge_list(&mut ix.tables, |t: &TableInfo| t.id.clone(), upserts, removes);
    store(&ix)?;
    for id in removes {
      let _ = std::fs::remove_file(rows_file(id));
    }
  }
  emit();
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn csv_round_trip() {
    let text = "\u{feff}email;mật khẩu;ghi chú\r\na@b.vn;\"p;1\";\"dòng 1\ndòng 2\"\nc@d.vn;\"say \"\"hi\"\"\";\n";
    let recs = parse_csv(text);
    assert_eq!(recs.len(), 3);
    assert_eq!(recs[0], vec!["email", "mật khẩu", "ghi chú"]);
    assert_eq!(recs[1], vec!["a@b.vn", "p;1", "dòng 1\ndòng 2"]);
    assert_eq!(recs[2], vec!["c@d.vn", "say \"hi\"", ""]);
    let cols: Vec<String> = recs[0].clone();
    let rows: Vec<Row> = recs[1..].iter().map(|r| cols.iter().cloned().zip(r.iter().map(|v| Value::String(v.clone()))).collect()).collect();
    let out = to_csv(&cols, &rows);
    assert!(out.starts_with('\u{feff}'));
    assert_eq!(parse_csv(&out), recs);
  }

  #[test]
  fn tabs_and_blank_lines() {
    assert_eq!(parse_csv("a\tb\n\n1\t2"), vec![vec!["a", "b"], vec!["1", "2"]]);
    assert_eq!(parse_csv("only"), vec![vec!["only"]]);
  }
}
