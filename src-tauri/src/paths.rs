//! Where the app keeps its data.
//!
//! Normal install: the OS app-data folder (`~/.local/share/<id>` on Linux,
//! `%APPDATA%\<id>` on Windows, `~/Library/Application Support/<id>` on
//! macOS). Portable mode: a `data` folder next to the executable, chosen when
//! a `portable` marker file sits beside the executable, when a `data` folder
//! made by an earlier portable run is there, or when
//! `CAMOU_MANAGER_PORTABLE=1` is set.

use std::path::{Path, PathBuf};

use once_cell::sync::OnceCell;
use serde::Serialize;

static PATHS: OnceCell<AppPaths> = OnceCell::new();

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPaths {
  pub portable: bool,
  pub root: PathBuf,
  pub settings_file: PathBuf,
  pub logs_dir: PathBuf,
  pub profiles_dir: PathBuf,
  pub browsers_dir: PathBuf,
  pub cache_dir: PathBuf,
  pub temp_dir: PathBuf,
}

impl AppPaths {
  fn from_root(root: PathBuf, portable: bool) -> Self {
    Self {
      portable,
      settings_file: root.join("settings.json"),
      logs_dir: root.join("logs"),
      profiles_dir: root.join("profiles"),
      browsers_dir: root.join("browsers"),
      cache_dir: root.join("cache"),
      temp_dir: root.join("tmp"),
      root,
    }
  }

  fn ensure_dirs(&self) -> std::io::Result<()> {
    for dir in [
      &self.root,
      &self.logs_dir,
      &self.profiles_dir,
      &self.browsers_dir,
      &self.cache_dir,
      &self.temp_dir,
    ] {
      std::fs::create_dir_all(dir)?;
    }
    Ok(())
  }
}

/// Portable when the executable's folder says so. On macOS the executable sits
/// inside the .app bundle, so the folder that holds the bundle is checked too.
pub(crate) fn portable_root() -> Option<PathBuf> {
  if std::env::var("CAMOU_MANAGER_PORTABLE").is_ok_and(|v| v == "1" || v == "true") {
    let exe_dir = exe_dir()?;
    return Some(exe_dir.join("data"));
  }
  // AppImage runs from a read-only mount; its real location is $APPIMAGE.
  let mut candidates = Vec::new();
  if let Ok(appimage) = std::env::var("APPIMAGE") {
    if let Some(parent) = Path::new(&appimage).parent() {
      candidates.push(parent.to_path_buf());
    }
  }
  if let Some(dir) = exe_dir() {
    candidates.push(dir.clone());
    // Foo.app/Contents/MacOS/foo -> folder holding Foo.app
    if let Some(bundle_parent) = dir.ancestors().nth(3) {
      if dir.ends_with("Contents/MacOS") {
        candidates.push(bundle_parent.to_path_buf());
      }
    }
  }
  candidates.into_iter().find_map(|dir| {
    let marker = dir.join("portable");
    let data = dir.join("data");
    (marker.exists() || data.join(".camou-manager-portable").exists()).then_some(data)
  })
}

fn exe_dir() -> Option<PathBuf> {
  std::env::current_exe().ok()?.parent().map(Path::to_path_buf)
}

/// Resolve the data folders once, at startup, before anything writes.
pub fn init(default_root: PathBuf) -> std::io::Result<&'static AppPaths> {
  let paths = match portable_root() {
    Some(root) => {
      let paths = AppPaths::from_root(root, true);
      paths.ensure_dirs()?;
      // Mark the folder so it stays portable even if the `portable` file is removed.
      let _ = std::fs::write(paths.root.join(".camou-manager-portable"), b"");
      paths
    }
    None => {
      let paths = AppPaths::from_root(default_root, false);
      paths.ensure_dirs()?;
      paths
    }
  };
  Ok(PATHS.get_or_init(|| paths))
}

pub fn get() -> &'static AppPaths {
  PATHS.get().expect("paths::init runs before anything reads the paths")
}

/// Write a file so a crash mid-write never leaves it half written.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
  let dir = path.parent().unwrap_or(Path::new("."));
  std::fs::create_dir_all(dir)?;
  let tmp = dir.join(format!(
    ".{}.tmp-{}",
    path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
    std::process::id()
  ));
  {
    use std::io::Write;
    let mut f = create_private(&tmp)?;
    f.write_all(bytes)?;
  }
  std::fs::rename(&tmp, path)
}

/// Create (or truncate) a file only the user can read: profiles, secrets and
/// archives hold cookies and proxy passwords.
pub fn create_private(path: &Path) -> std::io::Result<std::fs::File> {
  open_private(path, false)
}

/// Open a file only the user can read, appending or truncating.
pub fn open_private(path: &Path, append: bool) -> std::io::Result<std::fs::File> {
  let mut o = std::fs::OpenOptions::new();
  o.create(true);
  if append {
    o.append(true);
  } else {
    o.write(true).truncate(true);
  }
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    o.mode(0o600);
  }
  o.open(path)
}
