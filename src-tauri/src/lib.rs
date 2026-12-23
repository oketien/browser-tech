mod api;
mod automation;
mod browser_updates;
mod commands;
mod default_browser;
mod diagnostics;
mod engine;
mod i18n;
mod logging;
mod mcp_stdio;
mod paths;
mod profiles;
mod settings;
mod sync;
mod tray;
mod updater;
mod vault;

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use tauri::{AppHandle, Emitter, Manager, RunEvent, Runtime, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_window_state::StateFlags;

/// The app was started with --hidden (at login) and should stay in the tray.
pub(crate) static STARTED_HIDDEN: AtomicBool = AtomicBool::new(false);
/// The frontend has rendered and listens for events.
pub(crate) static FRONTEND_READY: AtomicBool = AtomicBool::new(false);
/// Links that arrived before the frontend could take them.
pub(crate) static PENDING_LINKS: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub const LINK_EVENT: &str = "link://open";

pub(crate) fn quit<R: Runtime>(app: &AppHandle<R>) {
  tracing::info!("quitting");
  app.exit(0);
}

/// Hand links from the OS to the window, or keep them until it is ready.
fn deliver_links<R: Runtime>(app: &AppHandle<R>, links: Vec<String>) {
  if links.is_empty() {
    return;
  }
  tracing::info!(count = links.len(), "links received");
  tray::show_main_window(app);
  if FRONTEND_READY.load(Ordering::SeqCst) {
    let _ = app.emit(LINK_EVENT, &links);
  } else {
    PENDING_LINKS.lock().extend(links);
  }
}

/// Portable: where the window's size and place are kept (the plugin's default
/// is the OS config folder). Decided before the data folder is set up, so from
/// the same rule.
fn window_state_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
  let builder = tauri_plugin_window_state::Builder::new().with_state_flags(StateFlags::all() - StateFlags::VISIBLE);
  match paths::portable_root() {
    // An absolute file name replaces the plugin's folder.
    Some(root) => builder.with_filename(root.join("window-state.json").to_string_lossy()).build(),
    None => builder.build(),
  }
}

/// The main window as tauri.conf.json describes it ("create": false there).
/// Portable: its WebView keeps its storage (local storage, caches) in the
/// data folder rather than in the OS app-data folder.
fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
  let Some(config) = app.config().app.windows.iter().find(|w| w.label == "main").cloned() else {
    return Ok(());
  };
  let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?;
  let p = paths::get();
  // WebView2 under a WebDriver: the folder the driver chose is where it
  // looks for the DevTools port, so the window uses that one.
  let driver_folder = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").filter(|_| cfg!(windows)).map(std::path::PathBuf::from);
  if cfg!(windows) {
    for (k, v) in std::env::vars().filter(|(k, _)| k.starts_with("WEBVIEW2_")) {
      eprintln!("webview2 env {k}={v}");
    }
  }
  if let Some(dir) = driver_folder {
    #[cfg(windows)]
    {
      // The driver's switches (--remote-debugging-port among them) go in
      // with wry's own defaults, as one --disable-features list.
      if let Ok(extra) = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
        builder = builder.additional_browser_args(&driver_browser_args(&extra));
      }
      let probe = dir.clone();
      std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(15));
        let list = |d: &std::path::Path| {
          std::fs::read_dir(d).map(|r| r.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect::<Vec<_>>().join(", ")).unwrap_or_else(|e| e.to_string())
        };
        eprintln!("webview2 folder {}: {}", probe.display(), list(&probe));
        eprintln!("webview2 folder EBWebView: {}", list(&probe.join("EBWebView")));
      });
    }
    builder = builder.data_directory(dir);
  } else if p.portable {
    builder = builder.data_directory(p.root.join("webview"));
  }
  builder.build()?;
  Ok(())
}

/// wry's default switches plus a WebDriver's, with one merged --disable-features.
#[cfg(windows)]
fn driver_browser_args(extra: &str) -> String {
  let mut features = vec!["msWebOOUI".to_string(), "msPdfOOUI".into(), "msSmartScreenProtection".into()];
  let mut out = Vec::new();
  for a in extra.split_whitespace() {
    match a.strip_prefix("--disable-features=") {
      Some(list) => features.extend(list.split(',').filter(|f| !f.is_empty()).map(str::to_string)),
      None => out.push(a.to_string()),
    }
  }
  out.insert(0, format!("--disable-features={}", features.join(",")));
  out.join(" ")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  paths::private_umask();
  let app = tauri::Builder::default()
    // First, so a second launch hands its links to this one and exits.
    .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
      let links = default_browser::links_from_args(argv);
      if links.is_empty() {
        tray::show_main_window(app);
      } else {
        deliver_links(app, links);
      }
    }))
    .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_os::init())
    .plugin(tauri_plugin_process::init())
    .plugin(tauri_plugin_updater::Builder::new().build())
    .plugin(window_state_plugin())
    .setup(|app| {
      paths::init(app.path().app_data_dir()?)?;
      create_main_window(app)?;
      // Before anything reads a file with secrets in it.
      vault::init();
      let s = settings::load();
      logging::init(&s.log_level);
      logging::attach_app(app.handle().clone());
      logging::prune(s.log_retention_days);
      vault::log_start();
      paths::lock_down();
      tracing::info!(
        version = %app.package_info().version,
        portable = paths::get().portable,
        os = std::env::consts::OS,
        "starting"
      );

      let args: Vec<String> = std::env::args().collect();
      let hidden = args.iter().any(|a| a == "--hidden") && s.start_minimized && s.show_tray_icon;
      STARTED_HIDDEN.store(hidden, Ordering::SeqCst);
      PENDING_LINKS.lock().extend(default_browser::links_from_args(args));

      if s.show_tray_icon {
        tray::create(app.handle())?;
      }
      engine::init(app.handle());
      profiles::init(app.handle());
      profiles::launcher::init();
      profiles::robot::init();
      automation::init();
      sync::shares::init();
      profiles::extensions::init();
      sync::init(app.handle());
      api::apply();
      browser_updates::start(app.handle().clone());
      // The secrets every file above held are known now.
      std::thread::spawn(logging::scrub_old_files);
      // The OS entry follows the setting, also when it was changed elsewhere.
      if app.autolaunch().is_enabled().unwrap_or(false) != s.launch_at_login {
        commands::sync_autostart(app.handle(), s.launch_at_login);
      }

      // If the frontend never reports in (a crash in the page), show the
      // window anyway so the user is not left with nothing.
      let handle = app.handle().clone();
      std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(8));
        if !FRONTEND_READY.load(Ordering::SeqCst) && !STARTED_HIDDEN.load(Ordering::SeqCst) {
          tracing::warn!("frontend did not report ready; showing the window");
          tray::show_main_window(&handle);
        }
      });
      Ok(())
    })
    .on_window_event(|window, event| {
      if let WindowEvent::CloseRequested { api, .. } = event {
        let s = settings::get();
        if window.label() == "main" && s.close_to_tray && s.show_tray_icon {
          api.prevent_close();
          let _ = window.hide();
        }
      }
    })
    .invoke_handler(tauri::generate_handler![
      commands::app_info,
      commands::api_status,
      commands::vault_status,
      commands::vault_reset,
      commands::api_regenerate_token,
      commands::api_save_sdk,
      commands::profile_automation,
      commands::frontend_ready,
      commands::take_pending_links,
      commands::get_settings,
      commands::update_settings,
      commands::reset_settings,
      commands::autostart_enabled,
      commands::log_entries,
      commands::log_files,
      commands::read_log_file,
      commands::clear_logs,
      commands::log_from_frontend,
      commands::get_diagnostics,
      commands::export_bug_report,
      commands::open_app_folder,
      commands::default_browser_status,
      commands::set_default_browser,
      commands::check_update,
      commands::install_update,
      commands::set_running_profiles,
      commands::quit_app,
      commands::show_window,
      commands::hide_window,
      commands::engine_call,
      commands::engine_status,
      commands::engine_restart,
      commands::browsers_check_updates,
      commands::reveal_path,
      commands::open_app_file,
      profiles::commands::profiles_list,
      profiles::commands::profile_launch,
      profiles::commands::profiles_launch_many,
      profiles::commands::profile_close,
      profiles::commands::profile_kill,
      profiles::commands::profiles_close_many,
      profiles::commands::profile_control,
      profiles::commands::profile_check,
      profiles::commands::library_get,
      profiles::commands::profiles_create,
      profiles::commands::profiles_cancel_job,
      profiles::commands::profiles_update,
      profiles::commands::profiles_bulk_update,
      profiles::commands::profiles_reorder,
      profiles::commands::profiles_clone,
      profiles::commands::profiles_regenerate,
      profiles::commands::profiles_switch_engine,
      profiles::commands::profiles_trash,
      profiles::commands::profiles_restore,
      profiles::commands::profiles_delete,
      profiles::commands::profiles_empty_trash,
      profiles::commands::profiles_unlock,
      profiles::commands::cookies_list,
      profiles::commands::cookies_write,
      profiles::commands::cookies_copy,
      profiles::commands::cookies_check,
      profiles::commands::cookies_export_file,
      profiles::commands::cookies_export_many,
      profiles::commands::storage_origins,
      profiles::commands::storage_local_get,
      profiles::commands::storage_call,
      profiles::commands::robot_list,
      profiles::commands::robot_save,
      profiles::commands::robot_delete,
      profiles::commands::robot_set_enabled,
      profiles::commands::robot_start,
      profiles::commands::robot_stop,
      profiles::commands::robot_log,
      profiles::commands::robot_clear_log,
      automation::commands::agent_settings_get,
      automation::commands::agent_settings_save,
      automation::commands::agent_check,
      automation::commands::agent_chats,
      automation::commands::agent_chat_get,
      automation::commands::agent_chat_new,
      automation::commands::agent_chat_update,
      automation::commands::agent_chat_delete,
      automation::commands::agent_send,
      automation::commands::agent_stop,
      automation::commands::agent_handoff,
      automation::commands::agent_answer,
      automation::commands::agent_take_over,
      automation::commands::agent_return_control,
      automation::commands::agent_show_profile,
      automation::commands::task_test_notice,
      automation::commands::mcp_command,
      sync::commands::sync_status,
      sync::commands::sync_server_info,
      sync::commands::sync_register,
      sync::commands::sync_login,
      sync::commands::sync_device_start,
      sync::commands::sync_device_cancel,
      sync::commands::sync_device_lookup,
      sync::commands::sync_device_approve,
      sync::commands::sync_device_deny,
      sync::commands::sync_recover,
      sync::commands::sync_change_password,
      sync::commands::sync_logout,
      sync::commands::sync_delete_account,
      sync::commands::sync_devices,
      sync::commands::sync_revoke_device,
      sync::commands::sync_rename,
      sync::commands::sync_config_save,
      sync::commands::sync_first_choice,
      sync::commands::sync_now,
      sync::commands::sync_skip_profiles,
      sync::commands::sync_locks,
      sync::commands::sync_force_unlock,
      sync::commands::sync_conflicts,
      sync::commands::sync_conflicts_clear,
      sync::commands::sync_versions,
      sync::commands::sync_restore_version,
      sync::commands::sync_snapshots,
      sync::commands::sync_snapshot_create,
      sync::commands::sync_snapshot_delete,
      sync::commands::sync_snapshot_restore,
      sync::commands::sync_usage,
      sync::commands::sync_activity,
      sync::teams::sync_teams,
      sync::teams::sync_team_create,
      sync::shares::share_start,
      sync::shares::share_stop,
      sync::shares::share_update,
      sync::shares::share_list,
      sync::shares::share_inbox,
      sync::shares::share_dismiss,
      sync::shares::share_join,
      profiles::live::screen_open,
      profiles::live::screen_close,
      profiles::live::screen_input,
      profiles::live::screen_close_all,
      profiles::live::mirror_start,
      profiles::live::mirror_stop,
      profiles::live::mirror_status,
      profiles::live::mirror_remove,
      sync::teams::sync_team_rename,
      sync::teams::sync_team_delete,
      sync::teams::sync_team_members,
      sync::teams::sync_team_lookup,
      sync::teams::sync_team_add,
      sync::teams::sync_team_update,
      sync::teams::sync_team_remove,
      sync::teams::sync_team_leave,
      sync::teams::sync_team_transfer,
      sync::teams::sync_team_stats,
      sync::teams::sync_move_profiles,
      sync::commands::sync_admin,
      automation::commands::recipes_list,
      automation::commands::recipe_save,
      automation::commands::recipe_delete,
      automation::commands::recipe_used_by,
      automation::commands::recipe_duplicate,
      automation::commands::recipe_export,
      automation::commands::recipe_import,
      automation::commands::recipe_record_start,
      automation::commands::recipe_record_stop,
      automation::commands::recipe_recording,
      automation::commands::recipe_probe,
      automation::commands::recipe_run,
      automation::commands::runs_list,
      automation::commands::run_get,
      automation::commands::run_cancel,
      automation::commands::runs_clear,
      automation::commands::tables_list,
      automation::commands::table_rows,
      automation::commands::table_create,
      automation::commands::table_rename,
      automation::commands::table_delete,
      automation::commands::table_clear,
      automation::commands::table_delete_rows,
      automation::commands::table_add_row,
      automation::commands::table_set_cell,
      automation::commands::table_set_columns,
      automation::commands::table_import_csv,
      automation::commands::table_export,
      automation::commands::tasks_list,
      automation::commands::task_save,
      automation::commands::task_delete,
      automation::commands::task_set_enabled,
      automation::commands::task_run,
      automation::commands::task_stop,
      automation::commands::cron_preview,
      profiles::commands::profiles_lock,
      profiles::commands::profiles_lock_all,
      profiles::commands::profiles_import_sources,
      profiles::commands::profiles_import_browsers,
      profiles::commands::profiles_preview_import_file,
      profiles::commands::profiles_import_file,
      profiles::commands::extensions_list,
      profiles::commands::extensions_search,
      profiles::commands::extensions_add,
      profiles::commands::extensions_set,
      profiles::commands::extensions_delete,
      profiles::commands::extensions_assign,
      profiles::commands::extensions_check_updates,
      profiles::commands::extensions_update,
      profiles::commands::proxies_list,
      profiles::commands::proxies_save,
      profiles::commands::proxies_delete,
      profiles::commands::proxies_set_group,
      profiles::commands::proxies_import,
      profiles::commands::proxies_describe,
      profiles::commands::proxies_read_certificate,
      profiles::commands::proxies_export,
      profiles::commands::proxies_read_file,
      profiles::commands::proxies_export_file,
      profiles::commands::proxies_check,
      profiles::commands::proxies_check_settings,
      profiles::commands::proxies_assign,
      profiles::commands::profiles_set_password,
      profiles::commands::profiles_totp_add,
      profiles::commands::profiles_totp_remove,
      profiles::commands::profiles_totp_codes,
      profiles::commands::profiles_history,
      profiles::commands::profiles_screenshot,
      profiles::commands::profiles_data_usage,
      profiles::commands::profiles_clear_data,
      profiles::commands::profiles_using_build,
      profiles::commands::profiles_folder,
      profiles::commands::profiles_export,
      profiles::commands::profiles_backup,
      profiles::commands::profiles_inspect_file,
      profiles::commands::profiles_import,
      profiles::commands::profiles_restore_backup,
      profiles::commands::groups_save,
      profiles::commands::groups_delete,
      profiles::commands::groups_reorder,
      profiles::commands::groups_set_bookmarks,
      profiles::commands::statuses_save,
      profiles::commands::statuses_delete,
      profiles::commands::statuses_reorder,
      profiles::commands::tags_save,
      profiles::commands::tags_delete,
      profiles::commands::templates_save,
      profiles::commands::templates_delete,
      profiles::commands::fingerprint_os_targets,
    ])
    .build(tauri::generate_context!())
    .expect("error while building the app");

  app.run(|app, event| {
    let _ = &app; // only the macOS arms use it
    match event {
    #[cfg(target_os = "macos")]
    RunEvent::Opened { urls } => {
      deliver_links(app, urls.into_iter().map(|u| u.to_string()).collect());
    }
    #[cfg(target_os = "macos")]
    RunEvent::Reopen { .. } => tray::show_main_window(app),
    RunEvent::ExitRequested { api, code, .. } => {
      // The last window closing is not a quit while the tray icon stays.
      let s = settings::get();
      if code.is_none() && s.close_to_tray && s.show_tray_icon {
        api.prevent_exit();
      } else if profiles::launcher::running_count() > 0 && !profiles::launcher::is_shutting_down() {
        // Close the browsers first, so encrypted profiles are sealed again.
        api.prevent_exit();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
          profiles::launcher::shutdown().await;
          app.exit(code.unwrap_or(0));
        });
      }
    }
    RunEvent::Exit => {
      api::shutdown();
      // Portable: the window-state plugin (it saved just before this) makes
      // its default folder in the OS config folder even with a file name of
      // our own; it stays empty, so it goes.
      if paths::get().portable {
        if let Ok(dir) = app.path().app_config_dir() {
          let _ = std::fs::remove_dir(dir);
        }
      }
      tracing::info!("exited");
    }
    _ => {}
    }
  });
}

/// `camou-manager --mcp`: the MCP bridge on stdio, without the window.
pub fn mcp_stdio() {
  mcp_stdio::run()
}
