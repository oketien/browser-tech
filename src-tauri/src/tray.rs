//! The system tray icon and its menu.

use parking_lot::Mutex;
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::settings;

pub const TRAY_ID: &str = "main-tray";
pub const TRAY_EVENT: &str = "tray://action";

/// A running profile shown in the tray menu.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct RunningProfile {
  pub id: String,
  pub name: String,
}

static RUNNING: Mutex<Vec<RunningProfile>> = Mutex::new(Vec::new());

fn text(key: &str) -> &'static str {
  let vi = settings::get().language != "en";
  match (key, vi) {
    ("open", true) => "Mở Camou Manager",
    ("open", false) => "Open Camou Manager",
    ("running", true) => "Profile đang chạy",
    ("running", false) => "Running profiles",
    ("none", true) => "Không có profile nào đang chạy",
    ("none", false) => "No profiles running",
    ("new", true) => "Tạo profile mới",
    ("new", false) => "New profile",
    ("settings", true) => "Cài đặt",
    ("settings", false) => "Settings",
    ("quit", true) => "Thoát",
    ("quit", false) => "Quit",
    _ => "",
  }
}

fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
  let running = RUNNING.lock().clone();
  let mut sub = SubmenuBuilder::new(app, format!("{} ({})", text("running"), running.len()));
  if running.is_empty() {
    sub = sub.item(&MenuItemBuilder::with_id("noop", text("none")).enabled(false).build(app)?);
  } else {
    for p in &running {
      sub = sub.item(&MenuItemBuilder::with_id(format!("profile:{}", p.id), &p.name).build(app)?);
    }
  }
  MenuBuilder::new(app)
    .item(&MenuItemBuilder::with_id("open", text("open")).build(app)?)
    .separator()
    .item(&sub.build()?)
    .item(&MenuItemBuilder::with_id("new-profile", text("new")).build(app)?)
    .item(&MenuItemBuilder::with_id("settings", text("settings")).build(app)?)
    .separator()
    .item(&MenuItemBuilder::with_id("quit", text("quit")).build(app)?)
    .build()
}

pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
  if let Some(window) = app.get_webview_window("main") {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
  }
}

pub fn create<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
  if app.tray_by_id(TRAY_ID).is_some() {
    return Ok(());
  }
  let menu = build_menu(app)?;
  let mut builder = TrayIconBuilder::with_id(TRAY_ID)
    .tooltip("Camou Manager")
    .menu(&menu)
    .show_menu_on_left_click(false)
    .on_menu_event(|app, event| {
      let id = event.id().as_ref();
      match id {
        "open" => show_main_window(app),
        "quit" => crate::quit(app),
        "noop" => {}
        other => {
          // The window handles the rest (navigation, profile focus).
          show_main_window(app);
          let _ = app.emit(TRAY_EVENT, other.to_string());
        }
      }
    })
    .on_tray_icon_event(|tray: &TrayIcon<R>, event| {
      if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
        show_main_window(tray.app_handle());
      }
    });
  if let Some(icon) = app.default_window_icon() {
    builder = builder.icon(icon.clone());
  }
  builder.build(app)?;
  Ok(())
}

pub fn remove<R: Runtime>(app: &AppHandle<R>) {
  let _ = app.remove_tray_by_id(TRAY_ID);
}

/// Rebuild the menu after the language or the running profiles change.
pub fn refresh<R: Runtime>(app: &AppHandle<R>) {
  if let Some(tray) = app.tray_by_id(TRAY_ID) {
    if let Ok(menu) = build_menu(app) {
      let _ = tray.set_menu(Some(menu));
    }
    let count = RUNNING.lock().len();
    let _ = tray.set_tooltip(Some(if count == 0 {
      "Camou Manager".to_string()
    } else {
      format!("Camou Manager ({count})")
    }));
  }
}

pub fn set_running<R: Runtime>(app: &AppHandle<R>, profiles: Vec<RunningProfile>) {
  *RUNNING.lock() = profiles;
  refresh(app);
}
