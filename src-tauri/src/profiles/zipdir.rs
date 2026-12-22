//! Folders in and out of zip archives, for exports, backups and sealed data.

use std::fs::File;
use std::io::{self, Read, Seek, Write};
use std::path::{Component, Path, PathBuf};

use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

/// Folder and file names a browser rebuilds by itself, or that only mean
/// something while it runs: left out of exports and sealed data.
pub const SKIP_NAMES: &[&str] = &[
  // Chromium
  "Cache",
  "Code Cache",
  "GPUCache",
  "GrShaderCache",
  "GraphiteDawnCache",
  "ShaderCache",
  "DawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "component_crx_cache",
  "Crashpad",
  "BrowserMetrics",
  "SingletonLock",
  "SingletonSocket",
  "SingletonCookie",
  "RunningChromeVersion",
  // Firefox
  "cache2",
  "startupCache",
  "thumbnails",
  "crashes",
  "minidumps",
  "lock",
  ".parentlock",
  "parent.lock",
  "safebrowsing",
  "shader-cache",
];

pub fn skip_volatile(rel: &Path) -> bool {
  rel.components().any(|c| matches!(c, Component::Normal(n) if SKIP_NAMES.iter().any(|s| n == *s)))
}

/// Zip path for a relative path: forward slashes on every OS.
fn zip_name(prefix: &str, rel: &Path) -> String {
  let mut parts: Vec<String> = Vec::new();
  if !prefix.is_empty() {
    parts.push(prefix.trim_end_matches('/').to_string());
  }
  parts.extend(rel.components().filter_map(|c| match c {
    Component::Normal(n) => Some(n.to_string_lossy().into_owned()),
    _ => None,
  }));
  parts.join("/")
}

/// Add every regular file under `src` as `prefix/...`. Links are skipped:
/// they point at things outside the profile or at a running browser.
/// Returns the bytes added.
pub fn add_dir<W: Write + Seek>(
  zip: &mut ZipWriter<W>,
  src: &Path,
  prefix: &str,
  skip: &dyn Fn(&Path) -> bool,
  compress: bool,
) -> io::Result<u64> {
  let mut total = 0u64;
  if !src.exists() {
    return Ok(0);
  }
  let walker = walkdir::WalkDir::new(src).follow_links(false).into_iter();
  for entry in walker.filter_entry(|e| {
    let rel = e.path().strip_prefix(src).unwrap_or(Path::new(""));
    rel.as_os_str().is_empty() || !skip(rel)
  }) {
    let entry = match entry {
      Ok(e) => e,
      // Gone between listing and reading (a temp file the browser removed).
      Err(e) if e.io_error().is_some_and(|x| x.kind() == io::ErrorKind::NotFound) => continue,
      Err(e) => return Err(io::Error::other(e)),
    };
    let rel = entry.path().strip_prefix(src).unwrap_or(Path::new(""));
    if rel.as_os_str().is_empty() {
      continue;
    }
    let ft = entry.file_type();
    let name = zip_name(prefix, rel);
    if ft.is_dir() {
      zip.add_directory(format!("{name}/"), SimpleFileOptions::default()).map_err(io::Error::other)?;
    } else if ft.is_file() {
      let mut f = match File::open(entry.path()) {
        Ok(f) => f,
        // A file another program holds open (Windows) is skipped, not fatal.
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
          tracing::warn!(path = %entry.path().display(), "skipped a file that could not be read");
          continue;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
        Err(e) => return Err(e),
      };
      let len = f.metadata()?.len();
      let method = if compress { CompressionMethod::Deflated } else { CompressionMethod::Stored };
      let options = SimpleFileOptions::default()
        .compression_method(method)
        .large_file(len >= u32::MAX as u64)
        .unix_permissions(0o600);
      zip.start_file(name, options).map_err(io::Error::other)?;
      total += io::copy(&mut f, zip)?;
    }
  }
  Ok(total)
}

/// Add one file as `name`. Returns the bytes added.
pub fn add_file<W: Write + Seek>(zip: &mut ZipWriter<W>, src: &Path, name: &str) -> io::Result<u64> {
  let mut f = File::open(src)?;
  let len = f.metadata()?.len();
  let options = SimpleFileOptions::default()
    .compression_method(CompressionMethod::Deflated)
    .large_file(len >= u32::MAX as u64)
    .unix_permissions(0o600);
  zip.start_file(name, options).map_err(io::Error::other)?;
  io::copy(&mut f, zip)
}

pub fn add_bytes<W: Write + Seek>(zip: &mut ZipWriter<W>, name: &str, bytes: &[u8]) -> io::Result<()> {
  let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated).unix_permissions(0o600);
  zip.start_file(name, options).map_err(io::Error::other)?;
  zip.write_all(bytes)
}

pub fn read_entry<R: Read + Seek>(zip: &mut ZipArchive<R>, name: &str) -> anyhow::Result<Option<Vec<u8>>> {
  match zip.by_name(name) {
    Ok(mut f) => {
      if f.size() > 64 << 20 {
        anyhow::bail!("{name} is too large");
      }
      let mut out = Vec::with_capacity(f.size() as usize);
      f.read_to_end(&mut out)?;
      Ok(Some(out))
    }
    Err(zip::result::ZipError::FileNotFound) => Ok(None),
    Err(e) => Err(e.into()),
  }
}

/// Extract the entries under `prefix/` into `dest`, refusing any that would
/// land outside it. Returns the files written.
pub fn extract_prefix<R: Read + Seek>(zip: &mut ZipArchive<R>, prefix: &str, dest: &Path) -> anyhow::Result<usize> {
  let prefix = if prefix.is_empty() { String::new() } else { format!("{}/", prefix.trim_end_matches('/')) };
  let mut count = 0;
  std::fs::create_dir_all(dest)?;
  for i in 0..zip.len() {
    let mut f = zip.by_index(i)?;
    let Some(name) = f.enclosed_name() else {
      anyhow::bail!("unsafe path in archive: {}", f.name());
    };
    let name_str = name.to_string_lossy().replace('\\', "/");
    let Some(rel) = name_str.strip_prefix(&prefix) else { continue };
    if rel.is_empty() {
      continue;
    }
    let out: PathBuf = dest.join(rel);
    if !out.starts_with(dest) {
      anyhow::bail!("unsafe path in archive: {}", f.name());
    }
    if f.is_dir() {
      std::fs::create_dir_all(&out)?;
      continue;
    }
    if f.is_symlink() {
      continue;
    }
    if let Some(parent) = out.parent() {
      std::fs::create_dir_all(parent)?;
    }
    let mut w = crate::paths::create_private(&out)?;
    io::copy(&mut f, &mut w)?;
    count += 1;
  }
  Ok(count)
}

/// Extract the file entry `name` to `dest` (any size, unlike `read_entry`).
/// False when the archive has no such file.
pub fn extract_file<R: Read + Seek>(zip: &mut ZipArchive<R>, name: &str, dest: &Path) -> anyhow::Result<bool> {
  let mut f = match zip.by_name(name) {
    Ok(f) => f,
    Err(zip::result::ZipError::FileNotFound) => return Ok(false),
    Err(e) => return Err(e.into()),
  };
  if !f.is_file() {
    return Ok(false);
  }
  if let Some(parent) = dest.parent() {
    std::fs::create_dir_all(parent)?;
  }
  let mut w = crate::paths::create_private(dest)?;
  io::copy(&mut f, &mut w)?;
  Ok(true)
}

/// Size of a folder on disk (links not followed).
pub fn dir_size(path: &Path) -> u64 {
  walkdir::WalkDir::new(path)
    .follow_links(false)
    .into_iter()
    .filter_map(Result::ok)
    .filter(|e| e.file_type().is_file())
    .filter_map(|e| e.metadata().ok())
    .map(|m| m.len())
    .sum()
}

/// Copy a folder, skipping what `skip` names and links.
pub fn copy_dir(src: &Path, dest: &Path, skip: &dyn Fn(&Path) -> bool) -> io::Result<u64> {
  let mut total = 0;
  if !src.exists() {
    return Ok(0);
  }
  std::fs::create_dir_all(dest)?;
  let walker = walkdir::WalkDir::new(src).follow_links(false).into_iter();
  for entry in walker.filter_entry(|e| {
    let rel = e.path().strip_prefix(src).unwrap_or(Path::new(""));
    rel.as_os_str().is_empty() || !skip(rel)
  }) {
    let entry = match entry {
      Ok(e) => e,
      // Gone between listing and reading (a temp file the browser removed).
      Err(e) if e.io_error().is_some_and(|x| x.kind() == io::ErrorKind::NotFound) => continue,
      Err(e) => return Err(io::Error::other(e)),
    };
    let rel = entry.path().strip_prefix(src).unwrap_or(Path::new(""));
    let target = dest.join(rel);
    if entry.file_type().is_dir() {
      std::fs::create_dir_all(&target)?;
    } else if entry.file_type().is_file() {
      total += std::fs::copy(entry.path(), &target)?;
    }
  }
  Ok(total)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn round_trip_skips_caches_and_refuses_escapes() {
    let tmp = std::env::temp_dir().join(format!("camou-zipdir-{}", std::process::id()));
    let src = tmp.join("src");
    std::fs::create_dir_all(src.join("Default/Cache")).unwrap();
    std::fs::create_dir_all(src.join("Default/Local Storage")).unwrap();
    std::fs::write(src.join("Default/Cookies"), b"c").unwrap();
    std::fs::write(src.join("Default/Cache/data_0"), b"cache").unwrap();
    std::fs::write(src.join("Default/Local Storage/x"), b"ls").unwrap();
    let mut buf = io::Cursor::new(Vec::new());
    {
      let mut zip = ZipWriter::new(&mut buf);
      add_dir(&mut zip, &src, "p/data", &skip_volatile, true).unwrap();
      add_bytes(&mut zip, "p/profile.json", b"{}").unwrap();
      zip.finish().unwrap();
    }
    buf.set_position(0);
    let mut zip = ZipArchive::new(buf).unwrap();
    let dest = tmp.join("dest");
    assert_eq!(extract_prefix(&mut zip, "p/data", &dest).unwrap(), 2);
    assert_eq!(std::fs::read(dest.join("Default/Cookies")).unwrap(), b"c");
    assert!(!dest.join("Default/Cache").exists());
    assert_eq!(read_entry(&mut zip, "p/profile.json").unwrap().unwrap(), b"{}");

    // An entry that climbs out of the archive root is refused.
    let mut buf = io::Cursor::new(Vec::new());
    {
      let mut zip = ZipWriter::new(&mut buf);
      zip.start_file("p/data/../../../evil", SimpleFileOptions::default()).unwrap();
      zip.write_all(b"x").unwrap();
      zip.finish().unwrap();
    }
    buf.set_position(0);
    let mut zip = ZipArchive::new(buf).unwrap();
    assert!(extract_prefix(&mut zip, "p/data", &tmp.join("dest2")).is_err());
    assert!(!tmp.join("evil").exists());
    let _ = std::fs::remove_dir_all(&tmp);
  }
}
