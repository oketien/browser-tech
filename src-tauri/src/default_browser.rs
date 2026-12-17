//! Registering the app as the system's web browser, so links opened from
//! other apps arrive here and the user picks which profile opens them.
//!
//! - Linux: a user-level .desktop file plus `xdg-settings`/`xdg-mime`.
//! - Windows: the per-user registry entries of a "StartMenuInternet" client;
//!   Windows lets only the user pick the default, so this opens Default Apps.
//! - macOS: LaunchServices, which asks the user to confirm.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultBrowserStatus {
  /// The app is registered as a browser the system can choose.
  pub registered: bool,
  /// The app is the system's default browser.
  pub is_default: bool,
  /// The OS needs the user to finish the choice in its own settings.
  pub needs_user_action: bool,
}

/// Link arguments the OS hands the app: http(s) URLs and local HTML files.
pub fn links_from_args<I: IntoIterator<Item = String>>(args: I) -> Vec<String> {
  args
    .into_iter()
    .skip(1)
    .filter(|a| !a.starts_with("--"))
    .filter_map(|a| {
      let lower = a.to_ascii_lowercase();
      if lower.starts_with("http://") || lower.starts_with("https://") {
        Some(a)
      } else if lower.starts_with("file://") {
        Some(a)
      } else if (lower.ends_with(".html") || lower.ends_with(".htm") || lower.ends_with(".xhtml"))
        && std::path::Path::new(&a).exists()
      {
        url::Url::from_file_path(std::fs::canonicalize(&a).ok()?).ok().map(|u| u.to_string())
      } else {
        None
      }
    })
    .collect()
}

#[cfg(target_os = "linux")]
mod imp {
  use super::DefaultBrowserStatus;
  use std::path::PathBuf;
  use std::process::Command;

  const DESKTOP_NAME: &str = "camou-manager-links.desktop";
  const MIME_TYPES: [&str; 4] = ["x-scheme-handler/http", "x-scheme-handler/https", "text/html", "application/xhtml+xml"];

  fn desktop_path() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_DATA_HOME")
      .map(PathBuf::from)
      .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))?;
    Some(base.join("applications").join(DESKTOP_NAME))
  }

  fn previous_file() -> PathBuf {
    crate::paths::get().root.join("previous-default-browser.txt")
  }

  fn exec_path() -> String {
    // An AppImage must be started through its own file, not the mount.
    std::env::var("APPIMAGE")
      .ok()
      .or_else(|| std::env::current_exe().ok().map(|p| p.display().to_string()))
      .unwrap_or_else(|| "camou-manager".into())
  }

  fn quote(path: &str) -> String {
    if path.contains([' ', '"', '\\', '$', '`']) {
      format!("\"{}\"", path.replace('\\', "\\\\").replace('"', "\\\"").replace('$', "\\$").replace('`', "\\`"))
    } else {
      path.to_string()
    }
  }

  fn current_default() -> Option<String> {
    let out = Command::new("xdg-settings").args(["get", "default-web-browser"]).output().ok()?;
    let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!name.is_empty()).then_some(name)
  }

  pub fn status() -> DefaultBrowserStatus {
    let registered = desktop_path().is_some_and(|p| p.exists());
    DefaultBrowserStatus {
      registered,
      is_default: registered && current_default().as_deref() == Some(DESKTOP_NAME),
      needs_user_action: false,
    }
  }

  pub fn set_default() -> anyhow::Result<DefaultBrowserStatus> {
    let path = desktop_path().ok_or_else(|| anyhow::anyhow!("HOME is not set"))?;
    std::fs::create_dir_all(path.parent().unwrap())?;
    let content = format!(
      "[Desktop Entry]\nType=Application\nName=Camou Manager\nComment=Open links in a Camou Manager profile\n\
       Exec={} %u\nIcon=camou-manager\nTerminal=false\nNoDisplay=true\nCategories=Network;WebBrowser;\nMimeType={};\n",
      quote(&exec_path()),
      MIME_TYPES.join(";")
    );
    std::fs::write(&path, content)?;
    if let Some(previous) = current_default().filter(|p| p != DESKTOP_NAME) {
      let _ = std::fs::write(previous_file(), previous);
    }
    let _ = Command::new("update-desktop-database").arg(path.parent().unwrap()).status();
    let mut args = vec!["default", DESKTOP_NAME];
    args.extend(MIME_TYPES);
    Command::new("xdg-mime").args(&args).status()?;
    let ok = Command::new("xdg-settings").args(["set", "default-web-browser", DESKTOP_NAME]).status()?.success();
    if !ok {
      tracing::warn!("xdg-settings could not set the default browser; the MIME defaults are set");
    }
    Ok(status())
  }

  pub fn unset_default() -> anyhow::Result<DefaultBrowserStatus> {
    if let Ok(previous) = std::fs::read_to_string(previous_file()) {
      let previous = previous.trim();
      if !previous.is_empty() {
        let _ = Command::new("xdg-settings").args(["set", "default-web-browser", previous]).status();
        let mut args = vec!["default", previous];
        args.extend(MIME_TYPES);
        let _ = Command::new("xdg-mime").args(&args).status();
      }
      let _ = std::fs::remove_file(previous_file());
    }
    if let Some(path) = desktop_path() {
      let _ = std::fs::remove_file(&path);
      let _ = Command::new("update-desktop-database").arg(path.parent().unwrap()).status();
    }
    Ok(status())
  }
}

#[cfg(windows)]
mod imp {
  use super::DefaultBrowserStatus;
  use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
  use winreg::RegKey;

  const PROG_ID: &str = "CamouManagerURL";
  const CLIENT_KEY: &str = r"Software\Clients\StartMenuInternet\CamouManager";
  const APP_NAME: &str = "Camou Manager";

  fn exe() -> anyhow::Result<String> {
    Ok(std::env::current_exe()?.display().to_string())
  }

  fn user_choice(scheme: &str) -> Option<String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
      .open_subkey_with_flags(
        format!(r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\{scheme}\UserChoice"),
        KEY_READ,
      )
      .ok()?;
    key.get_value::<String, _>("ProgId").ok()
  }

  pub fn status() -> DefaultBrowserStatus {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let registered = hkcu.open_subkey(CLIENT_KEY).is_ok();
    let is_default = user_choice("http").as_deref() == Some(PROG_ID) && user_choice("https").as_deref() == Some(PROG_ID);
    DefaultBrowserStatus { registered, is_default, needs_user_action: registered && !is_default }
  }

  pub fn set_default() -> anyhow::Result<DefaultBrowserStatus> {
    let exe = exe()?;
    let command = format!("\"{exe}\" \"%1\"");
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    let (prog, _) = hkcu.create_subkey(format!(r"Software\Classes\{PROG_ID}"))?;
    prog.set_value("", &format!("{APP_NAME} URL"))?;
    prog.set_value("URL Protocol", &"")?;
    prog.create_subkey("DefaultIcon")?.0.set_value("", &format!("\"{exe}\",0"))?;
    prog.create_subkey(r"shell\open\command")?.0.set_value("", &command)?;

    let (client, _) = hkcu.create_subkey(CLIENT_KEY)?;
    client.set_value("", &APP_NAME)?;
    client.create_subkey("DefaultIcon")?.0.set_value("", &format!("\"{exe}\",0"))?;
    client.create_subkey(r"shell\open\command")?.0.set_value("", &format!("\"{exe}\""))?;
    let (caps, _) = client.create_subkey("Capabilities")?;
    caps.set_value("ApplicationName", &APP_NAME)?;
    caps.set_value("ApplicationDescription", &"Open links in a Camou Manager profile")?;
    caps.set_value("ApplicationIcon", &format!("\"{exe}\",0"))?;
    let (urls, _) = caps.create_subkey("URLAssociations")?;
    urls.set_value("http", &PROG_ID)?;
    urls.set_value("https", &PROG_ID)?;
    let (files, _) = caps.create_subkey("FileAssociations")?;
    for ext in [".htm", ".html", ".xhtml"] {
      files.set_value(ext, &PROG_ID)?;
    }
    let (registered, _) = hkcu.create_subkey(r"Software\RegisteredApplications")?;
    registered.set_value(APP_NAME, &format!(r"{CLIENT_KEY}\Capabilities"))?;

    // Windows keeps the final choice for the user.
    let _ = std::process::Command::new("cmd")
      .args(["/C", "start", "", &format!("ms-settings:defaultapps?registeredAppUser={APP_NAME}")])
      .spawn();
    Ok(status())
  }

  pub fn unset_default() -> anyhow::Result<DefaultBrowserStatus> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let _ = hkcu.delete_subkey_all(CLIENT_KEY);
    let _ = hkcu.delete_subkey_all(format!(r"Software\Classes\{PROG_ID}"));
    if let Ok(registered) = hkcu.open_subkey_with_flags(r"Software\RegisteredApplications", winreg::enums::KEY_ALL_ACCESS) {
      let _ = registered.delete_value(APP_NAME);
    }
    Ok(status())
  }
}

#[cfg(target_os = "macos")]
mod imp {
  use super::DefaultBrowserStatus;
  use core_foundation::base::TCFType;
  use core_foundation::string::{CFString, CFStringRef};

  #[link(name = "CoreServices", kind = "framework")]
  extern "C" {
    fn LSSetDefaultHandlerForURLScheme(scheme: CFStringRef, bundle_id: CFStringRef) -> i32;
    fn LSCopyDefaultHandlerForURLScheme(scheme: CFStringRef) -> CFStringRef;
  }

  const BUNDLE_ID: &str = "dev.camoumanager.desktop";

  fn previous_file() -> std::path::PathBuf {
    crate::paths::get().root.join("previous-default-browser.txt")
  }

  fn handler(scheme: &str) -> Option<String> {
    let scheme = CFString::new(scheme);
    unsafe {
      let raw = LSCopyDefaultHandlerForURLScheme(scheme.as_concrete_TypeRef());
      if raw.is_null() {
        return None;
      }
      Some(CFString::wrap_under_create_rule(raw).to_string())
    }
  }

  fn set_handler(scheme: &str, bundle: &str) -> i32 {
    let scheme = CFString::new(scheme);
    let bundle = CFString::new(bundle);
    unsafe { LSSetDefaultHandlerForURLScheme(scheme.as_concrete_TypeRef(), bundle.as_concrete_TypeRef()) }
  }

  pub fn status() -> DefaultBrowserStatus {
    let is_default = handler("http").is_some_and(|h| h.eq_ignore_ascii_case(BUNDLE_ID));
    DefaultBrowserStatus { registered: true, is_default, needs_user_action: false }
  }

  pub fn set_default() -> anyhow::Result<DefaultBrowserStatus> {
    if let Some(previous) = handler("http").filter(|h| !h.eq_ignore_ascii_case(BUNDLE_ID)) {
      let _ = std::fs::write(previous_file(), previous);
    }
    // macOS shows its own confirmation for each call.
    let http = set_handler("http", BUNDLE_ID);
    let https = set_handler("https", BUNDLE_ID);
    if http != 0 || https != 0 {
      tracing::warn!(http, https, "LaunchServices refused the default browser change");
    }
    Ok(status())
  }

  pub fn unset_default() -> anyhow::Result<DefaultBrowserStatus> {
    let previous = std::fs::read_to_string(previous_file())
      .ok()
      .map(|s| s.trim().to_string())
      .filter(|s| !s.is_empty())
      .unwrap_or_else(|| "com.apple.safari".into());
    set_handler("http", &previous);
    set_handler("https", &previous);
    let _ = std::fs::remove_file(previous_file());
    Ok(status())
  }
}

#[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
mod imp {
  use super::DefaultBrowserStatus;
  pub fn status() -> DefaultBrowserStatus {
    DefaultBrowserStatus { registered: false, is_default: false, needs_user_action: false }
  }
  pub fn set_default() -> anyhow::Result<DefaultBrowserStatus> {
    anyhow::bail!("not supported on this system")
  }
  pub fn unset_default() -> anyhow::Result<DefaultBrowserStatus> {
    Ok(status())
  }
}

pub use imp::{set_default, status, unset_default};

#[cfg(test)]
mod tests {
  use super::links_from_args;

  #[test]
  fn picks_urls_and_skips_flags_and_program_name() {
    let args = ["/usr/bin/camou-manager", "--hidden", "https://example.com/a?b=1", "not-a-link", "HTTP://X.ORG"]
      .map(String::from);
    assert_eq!(links_from_args(args), vec!["https://example.com/a?b=1".to_string(), "HTTP://X.ORG".to_string()]);
  }
}
