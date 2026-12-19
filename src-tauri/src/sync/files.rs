//! Folders synced as files: a profile's browser data, an extension's files,
//! a table's rows.
//!
//! A folder becomes a manifest: every file with its size, time and the ids of
//! its 4 MiB chunks. Only chunks the server lacks are uploaded; a download
//! fetches only files that differ and gives them the manifest's time, so the
//! next scan sees them as unchanged.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
use futures_util::{stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::api::Api;
use super::crypto::SpaceKey;

pub const CHUNK: usize = 4 << 20;
const PARALLEL: usize = 4;
/// Single files bigger than this are left out (a stray download, a dump).
const MAX_FILE: u64 = 2 << 30;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Entry {
  /// Relative path with forward slashes.
  pub p: String,
  pub s: u64,
  /// Modified time, milliseconds.
  pub m: i64,
  /// Chunk ids in order.
  #[serde(default)]
  pub c: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Manifest {
  pub files: Vec<Entry>,
  /// The space key version its chunks are sealed with (a team's key changes
  /// when someone leaves). Older lists have none: version 1.
  #[serde(default, skip_serializing_if = "is_zero")]
  pub kv: i64,
}

fn is_zero(v: &i64) -> bool {
  *v == 0
}

impl Manifest {
  pub fn key_version(&self) -> i64 {
    self.kv.max(1)
  }

  pub fn chunks(&self) -> Vec<String> {
    let mut set: Vec<String> = self.files.iter().flat_map(|f| f.c.iter().cloned()).collect();
    set.sort();
    set.dedup();
    set
  }
}

/// A file found on disk.
#[derive(Debug, Clone)]
pub struct Found {
  pub rel: String,
  pub size: u64,
  pub mtime: i64,
  pub abs: PathBuf,
}

impl Manifest {
  /// The files on disk are these (by path, size and time: a download sets
  /// the time, so equal means the same content arrived before).
  pub fn matches(&self, scan: &[Found]) -> bool {
    let mut a: Vec<(&str, u64, i64)> = self.files.iter().map(|e| (e.p.as_str(), e.s, e.m)).collect();
    let mut b: Vec<(&str, u64, i64)> = scan.iter().map(|f| (f.rel.as_str(), f.size, f.mtime)).collect();
    a.sort_unstable();
    b.sort_unstable();
    a == b
  }
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
  meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as i64)
}

fn rel_string(rel: &Path) -> Option<String> {
  let mut parts = Vec::new();
  for c in rel.components() {
    match c {
      Component::Normal(n) => parts.push(n.to_str()?.to_string()),
      _ => return None,
    }
  }
  Some(parts.join("/"))
}

/// Files under `root` whose path starts with one of `include` (a folder or a
/// file name), skipping what `skip` refuses. Sorted by path.
pub fn scan(root: &Path, include: &[&str], skip: &dyn Fn(&Path) -> bool) -> Result<Vec<Found>> {
  let mut out = Vec::new();
  for inc in include {
    let start = root.join(inc);
    let Ok(meta) = std::fs::symlink_metadata(&start) else { continue };
    if meta.is_file() {
      out.push(Found { rel: inc.to_string(), size: meta.len(), mtime: mtime_ms(&meta), abs: start });
      continue;
    }
    if !meta.is_dir() {
      continue;
    }
    let walker = walkdir::WalkDir::new(&start).follow_links(false).into_iter().filter_entry(|e| {
      let rel = e.path().strip_prefix(&start).unwrap_or(Path::new(""));
      rel.as_os_str().is_empty() || !skip(rel)
    });
    for e in walker {
      let e = match e {
        Ok(e) => e,
        Err(e) if e.io_error().is_some_and(|x| x.kind() == std::io::ErrorKind::NotFound) => continue,
        Err(e) => return Err(anyhow!(e)),
      };
      if !e.file_type().is_file() {
        continue;
      }
      let Ok(meta) = e.metadata() else { continue };
      if meta.len() > MAX_FILE {
        continue;
      }
      let Some(rel) = e.path().strip_prefix(root).ok().and_then(rel_string) else { continue };
      out.push(Found { rel, size: meta.len(), mtime: mtime_ms(&meta), abs: e.path().to_path_buf() });
    }
  }
  out.sort_by(|a, b| a.rel.cmp(&b.rel));
  out.dedup_by(|a, b| a.rel == b.rel);
  Ok(out)
}

/// A path from someone else's manifest: relative, inside one of `include`.
pub fn safe_rel(p: &str, include: &[&str]) -> bool {
  !p.is_empty()
    && p.len() < 1024
    && !p.contains('\\')
    && !p.contains('\0')
    && p.split('/').all(|s| !s.is_empty() && s != "." && s != "..")
    && !p.starts_with('/')
    && !p.contains(':')
    && include.iter().any(|i| p == *i || p.starts_with(&format!("{i}/")))
}

pub type Progress = Arc<dyn Fn(u64, u64) + Send + Sync>;

fn read_at(path: &Path, offset: u64, len: usize) -> Result<Vec<u8>> {
  let mut f = std::fs::File::open(path)?;
  f.seek(SeekFrom::Start(offset))?;
  let mut buf = vec![0u8; len];
  let mut got = 0;
  while got < len {
    let n = f.read(&mut buf[got..])?;
    if n == 0 {
      break;
    }
    got += n;
  }
  buf.truncate(got);
  Ok(buf)
}

/// Chunk ids of a file, reading it once.
fn chunk_ids(key: &SpaceKey, f: &Found) -> Result<Vec<String>> {
  let mut ids = Vec::new();
  let mut file = std::fs::File::open(&f.abs).with_context(|| format!("reading {}", f.rel))?;
  let mut buf = vec![0u8; CHUNK];
  loop {
    let mut got = 0;
    while got < CHUNK {
      let n = file.read(&mut buf[got..])?;
      if n == 0 {
        break;
      }
      got += n;
    }
    if got == 0 {
      break;
    }
    ids.push(key.chunk_id(&buf[..got]));
    if got < CHUNK {
      break;
    }
  }
  Ok(ids)
}

/// Upload what changed since `prev` and return the new manifest. Files that
/// change while being read are caught by the size check and retried on the
/// next sync.
pub async fn upload(api: &Api, space: &str, (key, key_version): (Arc<SpaceKey>, i64), scan: Vec<Found>, prev: &Manifest, progress: Progress) -> Result<Manifest> {
  // Chunks sealed with an older key are not reused: everything goes up again
  // under the current one.
  let old: HashMap<&str, &Entry> = if prev.key_version() == key_version { prev.files.iter().map(|e| (e.p.as_str(), e)).collect() } else { HashMap::new() };
  let mut files = Vec::with_capacity(scan.len());
  let mut changed: Vec<(Found, usize)> = Vec::new();
  for f in &scan {
    match old.get(f.rel.as_str()) {
      Some(e) if e.s == f.size && e.m == f.mtime && (!e.c.is_empty() || f.size == 0) => files.push(Entry { p: f.rel.clone(), s: f.size, m: f.mtime, c: e.c.clone() }),
      _ => {
        changed.push((f.clone(), files.len()));
        files.push(Entry { p: f.rel.clone(), s: f.size, m: f.mtime, c: Vec::new() });
      }
    }
  }
  // Ids first, then ask which chunks the server lacks.
  let k = key.clone();
  let changed = tokio::task::spawn_blocking(move || -> Result<Vec<(Found, usize, Vec<String>)>> {
    changed.into_iter().map(|(f, i)| chunk_ids(&k, &f).map(|ids| (f, i, ids))).collect()
  })
  .await??;
  let mut wanted: Vec<String> = changed.iter().flat_map(|(_, _, ids)| ids.iter().cloned()).collect();
  wanted.sort();
  wanted.dedup();
  let mut missing = HashSet::new();
  for batch in wanted.chunks(5000) {
    let res = api.post(&format!("/spaces/{space}/blobs/missing"), json!({ "ids": batch })).await.map_err(|e| e.into_anyhow())?;
    for id in res["missing"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
      missing.insert(id.to_string());
    }
  }
  // Upload the missing ones, a few at a time.
  let mut jobs = Vec::new();
  let mut seen = HashSet::new();
  for (f, _, ids) in &changed {
    for (n, id) in ids.iter().enumerate() {
      if missing.contains(id) && seen.insert(id.clone()) {
        let len = CHUNK.min((f.size as usize).saturating_sub(n * CHUNK));
        jobs.push((f.abs.clone(), (n * CHUNK) as u64, len, id.clone()));
      }
    }
  }
  let total: u64 = jobs.iter().map(|j| j.2 as u64).sum();
  let done = Arc::new(std::sync::atomic::AtomicU64::new(0));
  progress(0, total);
  stream::iter(jobs.into_iter().map(|(path, offset, len, id)| {
    let (api, key, done, progress, space) = (api.clone(), key.clone(), done.clone(), progress.clone(), space.to_string());
    async move {
      let id2 = id.clone();
      let sealed = tokio::task::spawn_blocking(move || -> Result<Vec<u8>> {
        let plain = read_at(&path, offset, len)?;
        if key.chunk_id(&plain) != id2 {
          bail!("a file changed while it was read");
        }
        Ok(key.seal_chunk(&id2, &plain))
      })
      .await??;
      api.put_bytes(&format!("/spaces/{space}/blobs/{id}"), sealed).await.map_err(|e| e.into_anyhow())?;
      let d = done.fetch_add(len as u64, std::sync::atomic::Ordering::Relaxed) + len as u64;
      progress(d, total);
      Ok::<(), anyhow::Error>(())
    }
  }))
  .buffer_unordered(PARALLEL)
  .try_collect::<Vec<()>>()
  .await?;
  for (_, i, ids) in changed {
    files[i].c = ids;
  }
  Ok(Manifest { files, kv: key_version })
}

/// Make `root` hold exactly `target` (within `include`): fetch files that
/// differ, delete files it does not list.
pub async fn download(api: &Api, space: &str, key: Arc<SpaceKey>, root: &Path, include: &[&str], target: &Manifest, progress: Progress) -> Result<()> {
  for e in &target.files {
    if !safe_rel(&e.p, include) {
      bail!("the synced file list has a path that is not allowed: {}", e.p);
    }
    let expect = e.s.div_ceil(CHUNK as u64) as usize;
    if e.c.len() != expect || e.c.iter().any(|c| c.len() != 64) {
      bail!("the synced file list is damaged at {}", e.p);
    }
  }
  let r = root.to_path_buf();
  let inc: Vec<String> = include.iter().map(|s| s.to_string()).collect();
  let local = tokio::task::spawn_blocking(move || scan(&r, &inc.iter().map(String::as_str).collect::<Vec<_>>(), &|_| false)).await??;
  let have: HashMap<&str, &Found> = local.iter().map(|f| (f.rel.as_str(), f)).collect();
  let todo: Vec<&Entry> = target.files.iter().filter(|e| !have.get(e.p.as_str()).is_some_and(|f| f.size == e.s && f.mtime == e.m)).collect();
  let total: u64 = todo.iter().map(|e| e.s).sum();
  let done = Arc::new(std::sync::atomic::AtomicU64::new(0));
  progress(0, total);
  let tmp_dir = root.join(".sync-tmp");
  std::fs::create_dir_all(&tmp_dir)?;
  let result = async {
    for e in todo {
      let tmp = tmp_dir.join(uuid::Uuid::new_v4().to_string());
      let mut out = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
      // Chunks of one file come in order, a few in flight.
      let mut chunks = stream::iter(e.c.iter().cloned().map(|id| {
        let (api, key, space) = (api.clone(), key.clone(), space.to_string());
        async move {
          let sealed = api.get_bytes(&format!("/spaces/{space}/blobs/{id}")).await.map_err(|e| e.into_anyhow())?;
          tokio::task::spawn_blocking(move || key.open_chunk(&id, &sealed, CHUNK)).await?
        }
      }))
      .buffered(PARALLEL);
      let mut written = 0u64;
      while let Some(plain) = chunks.next().await {
        let plain = plain.with_context(|| format!("downloading {}", e.p))?;
        out.write_all(&plain)?;
        written += plain.len() as u64;
        let d = done.fetch_add(plain.len() as u64, std::sync::atomic::Ordering::Relaxed) + plain.len() as u64;
        progress(d, total);
      }
      out.flush()?;
      let f = out.into_inner().map_err(|e| anyhow!("{e}"))?;
      if written != e.s {
        bail!("{} came back with the wrong size", e.p);
      }
      f.set_modified(UNIX_EPOCH + Duration::from_millis(e.m.max(0) as u64))?;
      drop(f);
      let dest = root.join(&e.p);
      if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
      }
      // A folder where a file goes (or the reverse) is replaced.
      if dest.is_dir() {
        std::fs::remove_dir_all(&dest)?;
      }
      std::fs::rename(&tmp, &dest)?;
    }
    Ok::<(), anyhow::Error>(())
  }
  .await;
  let _ = std::fs::remove_dir_all(&tmp_dir);
  result?;
  // Files the target does not list go.
  let keep: HashSet<&str> = target.files.iter().map(|e| e.p.as_str()).collect();
  for f in &local {
    if !keep.contains(f.rel.as_str()) {
      let _ = std::fs::remove_file(&f.abs);
    }
  }
  for inc in include {
    remove_empty_dirs(&root.join(inc));
  }
  Ok(())
}

fn remove_empty_dirs(dir: &Path) {
  let Ok(rd) = std::fs::read_dir(dir) else { return };
  for e in rd.flatten() {
    if e.file_type().is_ok_and(|t| t.is_dir()) {
      remove_empty_dirs(&e.path());
    }
  }
  let _ = std::fs::remove_dir(dir);
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn paths_from_others_are_checked() {
    let inc = ["data", "data.sealed"];
    assert!(safe_rel("data/Default/Cookies", &inc));
    assert!(safe_rel("data.sealed", &inc));
    assert!(!safe_rel("data/../secrets.enc", &inc));
    assert!(!safe_rel("/etc/passwd", &inc));
    assert!(!safe_rel("profile.json", &inc));
    assert!(!safe_rel("data\\x", &inc));
    assert!(!safe_rel("data//x", &inc));
    assert!(!safe_rel("datax/y", &inc));
    assert!(!safe_rel("data/C:/x", &inc));
  }

  #[test]
  fn scans_skip_and_sort() {
    let dir = tempdir();
    std::fs::create_dir_all(dir.join("data/Default/Cache")).unwrap();
    std::fs::write(dir.join("data/Default/Cookies"), b"c").unwrap();
    std::fs::write(dir.join("data/Default/Cache/x"), b"cache").unwrap();
    std::fs::write(dir.join("data/Local State"), b"{}").unwrap();
    std::fs::write(dir.join("profile.json"), b"{}").unwrap();
    let found = scan(&dir, &["data", "data.sealed"], &crate::profiles::zipdir::skip_volatile).unwrap();
    let rels: Vec<&str> = found.iter().map(|f| f.rel.as_str()).collect();
    assert_eq!(rels, vec!["data/Default/Cookies", "data/Local State"]);
    // A manifest of the same files matches; a changed size or time does not.
    let mut m = Manifest { files: found.iter().rev().map(|f| Entry { p: f.rel.clone(), s: f.size, m: f.mtime, c: vec![] }).collect(), kv: 0 };
    assert!(m.matches(&found));
    m.files[0].m += 1;
    assert!(!m.matches(&found));
    m.files.pop();
    assert!(!m.matches(&found));
    std::fs::remove_dir_all(&dir).unwrap();
  }

  fn tempdir() -> PathBuf {
    let d = std::env::temp_dir().join(format!("camou-sync-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&d).unwrap();
    d
  }
}
