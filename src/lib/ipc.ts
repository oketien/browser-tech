import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type Theme = "system" | "light" | "dark";
/** The interface languages (src/lib/languages.ts names them; Rust: i18n.rs). */
export type Language = "vi" | "en" | "de" | "es" | "fr" | "ja" | "ko" | "pt" | "ru" | "tr" | "zh";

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
  defaultEngine: EngineId;
  defaultBrowserVersions: Record<string, string>;
  checkBrowserUpdates: boolean;
  autoUpdateBrowsers: boolean;
  includePrerelease: boolean;
  removeOldBrowsers: boolean;
  telemetryEnabled: boolean;
  /** Linux: hidden Camouwolf profiles draw on an Xvfb display instead of Chromium's headless mode. */
  hiddenVirtualDisplay: boolean;
  geoipSource: string;
  autoUpdateGeoip: boolean;
  nodePath: string;
  githubToken: string;
  trashRetentionDays: number;
  launchParallel: number;
  /** Launch guard: a profile without a proxy or VPN does not open (unless it or its group allows a direct connection). */
  requireProxy: boolean;
  apiEnabled: boolean;
  apiPort: number;
  apiToken: string;
  mcpEnabled: boolean;
  /** STUN server (host:port) the proxy check's UDP test asks; empty: the built-in public one. */
  proxyCheckStun: string;
  /** Columns and sort of the profile list. */
  profileTable?: { columns?: string[]; sort?: string; desc?: boolean };
}

/* ------------------------------------------------------------ engine */

export type EngineId = "camouwolf" | "camoucat";

export interface EngineStatus {
  running: boolean;
  nodePath: string | null;
  nodeVersion: string | null;
  script: string | null;
  pid: number | null;
  error: string | null;
  restarts: number;
  startedAt: string | null;
  /** The Node.js path in Settings could not be used (the engine runs on another one, or none). */
  nodePathProblem: { path: string; reason: "missing" | "not_node" | "too_old"; version: string | null } | null;
}

export interface EngineDescriptor {
  id: EngineId;
  title: string;
  core: "chromium" | "firefox";
  os: string;
  arch: string;
  supported: boolean;
  repo: string;
}

export interface EngineInfo {
  engineVersion: string;
  camoucoreVersion: string;
  playwrightVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  dataDir: string;
  browsersDir: string;
  telemetry: boolean;
  engines: EngineDescriptor[];
}

export interface AvailableBuild {
  id: string;
  version: string;
  build: string;
  prerelease: boolean;
  size: number | null;
  date: string | null;
  sha256: string | null;
  url: string;
  interface: number;
}

export interface AvailableList {
  engine: EngineId;
  stale: boolean;
  checkedAt: string;
  versions: AvailableBuild[];
  error?: string;
}

export interface InstalledBuild {
  engine: EngineId;
  id: string;
  version: string;
  build: string;
  prerelease: boolean;
  interface: number;
  path: string;
  executable: string;
  size: number;
  installedAt: string;
  releaseDate: string | null;
  sha256: string;
  verified: boolean;
  healthy: boolean;
  /** Profiles whose browser runs from this build: it cannot be removed or repaired now. */
  inUseBy: string[];
}

export interface VerifyResult {
  ok: boolean;
  checked: number;
  missing: string[];
  changed: string[];
  missingCount: number;
  changedCount: number;
  executableOk: boolean;
  /** The contents were compared (SHA-256), not only the sizes: builds installed by older versions of the app have no hashes. */
  hashed: boolean;
}

export interface UpdateCheck {
  engine: EngineId;
  supported: boolean;
  latest: AvailableBuild | null;
  newestInstalled: string | null;
  updateAvailable: boolean;
  error?: string;
}

export type JobPhase = "download" | "verify" | "extract" | "done" | "error" | "cancelled";

export interface BrowserJobEvent {
  type: "browser-job";
  jobId: string;
  engine: EngineId;
  versionId: string;
  phase: JobPhase;
  downloaded?: number;
  total?: number;
  speed?: number;
  /** Unpacking progress. */
  entries?: number;
  totalEntries?: number;
  error?: string;
  code?: string;
  installed?: InstalledBuild;
}

export interface GeoipStatus {
  source: string;
  path: string;
  installed: boolean;
  size: number;
  checkedAt: string | null;
  buildDate: string | null;
  needsUpdate: boolean;
  updating: boolean;
}

export interface GeoipJobEvent {
  type: "geoip-job";
  phase: "download" | "done" | "error";
  source: string;
  downloaded?: number;
  total?: number;
  error?: string;
  status?: GeoipStatus;
}

export interface GeoipSources {
  defaultName: string;
  active: string;
  sources: { name: string; deprecated: boolean; combined: boolean }[];
}

export interface GeoLookup {
  ip: string;
  locale: string;
  language: string;
  region: string | null;
  timezone: string;
  latitude: number;
  longitude: number;
}

/** A helper the engine runs beside the browsers: Xray-core, wireproxy-awg. */
export interface ToolStatus {
  id: "xray" | "wireproxy";
  title: string;
  repo: string;
  supported: boolean;
  installed: string | null;
  installedAt: string | null;
  latest: string | null;
  /** Why the update check failed (GitHub's answer), when it did. */
  checkError?: string | null;
  busy: boolean;
}

export interface ToolEvent {
  type: "tool-progress";
  tool: ToolStatus["id"];
  phase: "download" | "verify" | "extract" | "done" | "error";
  downloaded?: number;
  total?: number;
  version?: string;
  error?: string;
}

export type EngineEvent = BrowserJobEvent | GeoipJobEvent | ToolEvent;

function engineCall<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return invoke<T>("engine_call", { method, params });
}

export const engineApi = {
  status: () => invoke<EngineStatus>("engine_status"),
  restart: () => invoke<EngineStatus>("engine_restart"),
  info: () => engineCall<EngineInfo>("engine.info"),
  available: (engine: EngineId, refresh = false) => engineCall<AvailableList>("browsers.available", { engine, refresh }),
  installed: (engine?: EngineId) => engineCall<InstalledBuild[]>("browsers.installed", engine ? { engine } : {}),
  install: (engine: EngineId, id?: string, replace = false) =>
    engineCall<{ jobId: string; versionId: string; alreadyRunning: boolean }>("browsers.install", { engine, id, replace }),
  cancel: (jobId: string) => engineCall<{ cancelled: boolean }>("browsers.cancel", { jobId }),
  remove: (engine: EngineId, id: string) => engineCall<{ removed: boolean }>("browsers.remove", { engine, id }),
  verify: (engine: EngineId, id: string) => engineCall<VerifyResult>("browsers.verify", { engine, id }),
  jobs: () => engineCall<{ jobId: string; engine: EngineId; versionId: string; phase: JobPhase }[]>("browsers.jobs"),
  checkUpdates: () => invoke<UpdateCheck[]>("browsers_check_updates"),
  geoipSources: () => engineCall<GeoipSources>("geoip.sources"),
  geoipStatus: (source?: string) => engineCall<GeoipStatus>("geoip.status", source ? { source } : {}),
  geoipUpdate: (force = false, source?: string) =>
    engineCall<{ updated: boolean; status: GeoipStatus }>("geoip.update", { force, ...(source ? { source } : {}) }),
  geoipLookup: (ip?: string) => engineCall<GeoLookup>("geoip.lookup", ip ? { ip } : {}),
  tools: (check = false) => engineCall<ToolStatus[]>("tools.status", { check }),
  installTool: (tool: ToolStatus["id"]) => engineCall<{ tool: string; version: string }>("tools.install", { tool }),
  removeTool: (tool: ToolStatus["id"]) => engineCall<{ removed: boolean }>("tools.remove", { tool }),
  presets: (os?: string) => engineCall<DevicePreset[]>("fingerprint.presets", os ? { os } : {}),
  gpus: (engine: EngineId, os: string) => engineCall<{ vendor: string; renderer: string }[]>("fingerprint.gpus", { engine, os }),
  properties: (engine: EngineId, executable?: string) =>
    engineCall<{ property: string; type: string }[]>("fingerprint.properties", { engine, executable }),
};

/** A real-device fingerprint bundled with Camoucat. */
export interface DevicePreset {
  os: string;
  index: number;
  userAgent: string;
  cores: number | null;
  screen: string;
  gpu: string;
  voices: number;
}

/** A settings change: top-level keys replace; `shortcuts` merges, null removes. */
export type SettingsPatch = Partial<Omit<Settings, "shortcuts" | "defaultBrowserVersions">> & {
  shortcuts?: Record<string, string | null>;
  /** Merged key by key; null removes an engine's default. */
  defaultBrowserVersions?: Record<string, string | null>;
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
  /** What keeps updates off when not configured: no feed, or a feed without its signing key. */
  missing: "endpoint" | "pubkey" | null;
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
  revealPath: (path: string) => invoke<void>("reveal_path", { path }),
  openAppFile: (path: string) => invoke<void>("open_app_file", { path }),
};

export const events = {
  settingsChanged: "settings://changed",
  log: "log://entry",
  link: "link://open",
  tray: "tray://action",
  updateProgress: "update://progress",
  engine: "engine://event",
  engineStatus: "engine://status",
  browserUpdates: "browsers://updates",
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
