//! System and app facts for troubleshooting, and the bug report archive.

use std::io::Write;
use std::path::Path;

use serde::Serialize;
use sysinfo::{Disks, System};

use crate::{logging, paths, settings};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostics {
  pub app_version: String,
  pub tauri_version: String,
  pub webview_version: Option<String>,
  pub os_name: Option<String>,
  pub os_version: Option<String>,
  pub kernel_version: Option<String>,
  pub arch: String,
  pub hostname_hidden: bool,
  pub cpu_brand: String,
  pub cpu_cores: usize,
  pub total_memory_mb: u64,
  pub available_memory_mb: u64,
  pub data_dir: String,
  pub data_disk_free_mb: Option<u64>,
  pub data_disk_total_mb: Option<u64>,
  pub portable: bool,
  pub uptime_seconds: u64,
  pub process_memory_mb: Option<u64>,
  pub generated_at: String,
}

pub fn collect(app_version: &str) -> Diagnostics {
  let mut sys = System::new();
  sys.refresh_memory();
  sys.refresh_cpu_all();
  let pid = sysinfo::get_current_pid().ok();
  if let Some(pid) = pid {
    sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
  }
  let paths = paths::get();
  let disks = Disks::new_with_refreshed_list();
  // The disk whose mount point is the longest prefix of the data folder.
  let data_disk = disks
    .list()
    .iter()
    .filter(|d| paths.root.starts_with(d.mount_point()))
    .max_by_key(|d| d.mount_point().as_os_str().len());

  Diagnostics {
    app_version: app_version.to_string(),
    tauri_version: tauri::VERSION.to_string(),
    webview_version: tauri::webview_version().ok(),
    os_name: System::name(),
    os_version: System::long_os_version(),
    kernel_version: System::kernel_version(),
    arch: std::env::consts::ARCH.to_string(),
    hostname_hidden: true,
    cpu_brand: sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default(),
    cpu_cores: sys.cpus().len(),
    total_memory_mb: sys.total_memory() / 1_048_576,
    available_memory_mb: sys.available_memory() / 1_048_576,
    data_dir: paths.root.display().to_string(),
    data_disk_free_mb: data_disk.map(|d| d.available_space() / 1_048_576),
    data_disk_total_mb: data_disk.map(|d| d.total_space() / 1_048_576),
    portable: paths.portable,
    uptime_seconds: System::uptime(),
    process_memory_mb: pid.and_then(|p| sys.process(p)).map(|p| p.memory() / 1_048_576),
    generated_at: chrono::Local::now().to_rfc3339(),
  }
}

/// Settings with anything secret blanked, for sharing.
fn redacted_settings() -> serde_json::Value {
  let mut value = serde_json::to_value(settings::get()).unwrap_or_default();
  if let Some(obj) = value.as_object_mut() {
    for key in ["updatePubkey", "githubToken", "apiToken"] {
      if obj.contains_key(key) {
        obj.insert(key.into(), serde_json::Value::String("***".into()));
      }
    }
  }
  value
}

/// Write a zip with diagnostics, settings and recent logs to `dest`.
pub fn export_bug_report(dest: &Path, app_version: &str, user_note: &str) -> anyhow::Result<()> {
  let file = std::fs::File::create(dest)?;
  let mut zip = zip::ZipWriter::new(file);
  let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

  zip.start_file("diagnostics.json", options)?;
  zip.write_all(&serde_json::to_vec_pretty(&collect(app_version))?)?;

  zip.start_file("settings.json", options)?;
  zip.write_all(&serde_json::to_vec_pretty(&redacted_settings())?)?;

  if !user_note.trim().is_empty() {
    zip.start_file("note.txt", options)?;
    zip.write_all(logging::redact(user_note).as_bytes())?;
  }

  // The newest week of logs; they are redacted when written.
  for log in logging::log_files().into_iter().take(7) {
    let path = paths::get().logs_dir.join(&log.name);
    if let Ok(bytes) = std::fs::read(&path) {
      zip.start_file(format!("logs/{}", log.name), options)?;
      zip.write_all(&bytes)?;
    }
  }

  zip.start_file("recent-live-log.json", options)?;
  zip.write_all(&serde_json::to_vec_pretty(&logging::live_entries())?)?;

  zip.finish()?;
  Ok(())
}

#[cfg(test)]
mod tests {
  use std::io::Read;

  #[test]
  fn bug_report_holds_diagnostics_settings_note_and_hides_secrets() {
    let root = std::env::temp_dir().join(format!("camou-manager-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    crate::paths::init(root.clone()).unwrap();
    crate::settings::load();
    std::fs::write(crate::paths::get().logs_dir.join("camou-manager.log.2026-01-01"), "line one\n").unwrap();

    let dest = root.join("report.zip");
    super::export_bug_report(&dest, "9.9.9", "proxy socks5://bob:hunter2@1.2.3.4:1080 broke").unwrap();

    let mut zip = zip::ZipArchive::new(std::fs::File::open(&dest).unwrap()).unwrap();
    let names: Vec<String> = (0..zip.len()).map(|i| zip.by_index(i).unwrap().name().to_string()).collect();
    for expected in ["diagnostics.json", "settings.json", "note.txt", "logs/camou-manager.log.2026-01-01", "recent-live-log.json"] {
      assert!(names.iter().any(|n| n == expected), "missing {expected} in {names:?}");
    }
    let mut note = String::new();
    zip.by_name("note.txt").unwrap().read_to_string(&mut note).unwrap();
    assert!(!note.contains("hunter2"), "password leaked: {note}");
    let mut diag = String::new();
    zip.by_name("diagnostics.json").unwrap().read_to_string(&mut diag).unwrap();
    assert!(diag.contains("\"appVersion\": \"9.9.9\""));
    let _ = std::fs::remove_dir_all(&root);
  }
}
