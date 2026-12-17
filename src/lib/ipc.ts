import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type Theme = "system" | "light" | "dark";
export type Language = "vi" | "en";

export interface Settings {
  language: Language;
  theme: Theme;
  accentColor: string;
  uiScale: number;
  soundEnabled: boolean;
  soundVolume: number;
  closeToTray: boolean;
  showTrayIcon: boolean;
  launchAtLogin: boolean;
  startMinimized: boolean;
  checkUpdatesOnStart: boolean;
  updateEndpoint: string;
  updatePubkey: string;
  shortcuts: Record<string, string>;
  onboardingDone: boolean;
  dismissedTips: string[];
  showTips: boolean;
  lastSeenVersion: string;
  logLevel: "info" | "debug" | "trace";
  logRetentionDays: number;
  askProfileForLinks: boolean;
  defaultLinkProfile: string | null;
  sidebarCollapsed: boolean;
}

/** A settings change: top-level keys replace; `shortcuts` merges, null removes. */
export type SettingsPatch = Partial<Omit<Settings, "shortcuts">> & {
  shortcuts?: Record<string, string | null>;
};

export interface AppPaths {
  portable: boolean;
  root: string;
  settingsFile: string;
  logsDir: string;
  profilesDir: string;
  browsersDir: string;
  cacheDir: string;
  tempDir: string;
}

export interface AppInfo {
  name: string;
  version: string;
  os: string;
  arch: string;
  portable: boolean;
  startedHidden: boolean;
  paths: AppPaths;
}

export interface LogEntry {
  ts: string;
  level: string;
  target: string;
  message: string;
}

export interface LogFile {
  name: string;
  size: number;
  modified: string;
}

export interface Diagnostics {
  appVersion: string;
  tauriVersion: string;
  webviewVersion: string | null;
  osName: string | null;
  osVersion: string | null;
  kernelVersion: string | null;
  arch: string;
  cpuBrand: string;
  cpuCores: number;
  totalMemoryMb: number;
  availableMemoryMb: number;
  dataDir: string;
  dataDiskFreeMb: number | null;
  dataDiskTotalMb: number | null;
  portable: boolean;
  uptimeSeconds: number;
  processMemoryMb: number | null;
  generatedAt: string;
}

export interface DefaultBrowserStatus {
  registered: boolean;
  isDefault: boolean;
  needsUserAction: boolean;
}

export interface UpdateInfo {
  configured: boolean;
  available: boolean;
  currentVersion: string;
  version: string | null;
  notes: string | null;
  date: string | null;
}

export interface UpdateProgress {
  downloaded: number;
  total: number | null;
  done: boolean;
}

export type AppFolder = "data" | "logs" | "profiles" | "browsers";

export const api = {
  appInfo: () => invoke<AppInfo>("app_info"),
  frontendReady: () => invoke<void>("frontend_ready"),
  takePendingLinks: () => invoke<string[]>("take_pending_links"),
  getSettings: () => invoke<Settings>("get_settings"),
  updateSettings: (patch: SettingsPatch) => invoke<Settings>("update_settings", { patch }),
  resetSettings: () => invoke<Settings>("reset_settings"),
  autostartEnabled: () => invoke<boolean>("autostart_enabled"),
  logEntries: () => invoke<LogEntry[]>("log_entries"),
  logFiles: () => invoke<LogFile[]>("log_files"),
  readLogFile: (name: string, maxLines?: number) => invoke<string[]>("read_log_file", { name, maxLines }),
  clearLogs: () => invoke<number>("clear_logs"),
  log: (level: "error" | "warn" | "info" | "debug", message: string) =>
    invoke<void>("log_from_frontend", { level, message }).catch(() => {}),
  diagnostics: () => invoke<Diagnostics>("get_diagnostics"),
  exportBugReport: (path: string, note?: string) => invoke<void>("export_bug_report", { path, note }),
  openAppFolder: (which: AppFolder) => invoke<void>("open_app_folder", { which }),
  defaultBrowserStatus: () => invoke<DefaultBrowserStatus>("default_browser_status"),
  setDefaultBrowser: (enabled: boolean) => invoke<DefaultBrowserStatus>("set_default_browser", { enabled }),
  checkUpdate: () => invoke<UpdateInfo>("check_update"),
  installUpdate: () => invoke<void>("install_update"),
  setRunningProfiles: (profiles: { id: string; name: string }[]) =>
    invoke<void>("set_running_profiles", { profiles }),
  quit: () => invoke<void>("quit_app"),
  showWindow: () => invoke<void>("show_window"),
  hideWindow: () => invoke<void>("hide_window"),
};

export const events = {
  settingsChanged: "settings://changed",
  log: "log://entry",
  link: "link://open",
  tray: "tray://action",
  updateProgress: "update://progress",
} as const;

export function on<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
  return listen<T>(event, (e) => handler(e.payload));
}

/** Error text from a rejected invoke (the Rust side sends strings). */
export function errorMessage(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
