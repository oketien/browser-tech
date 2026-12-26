// What the fake backend keeps: the same shapes the Rust side sends.

import type { AppInfo, LogEntry, Settings } from "../../src/lib/ipc";
import type { ProxyEntry } from "../../src/lib/proxies";
import type { Recipe } from "../../src/lib/recipes";
import type { Cookie } from "../../src/lib/cookies";
import type { Chat, Handoff } from "../../src/lib/agent";
import type { HistoryEntry, Library, Profile, ProfileSettings } from "../../src/lib/profiles";

export interface FakeOptions {
  /** Settings to start with, over the defaults (onboarding is skipped unless asked). */
  settings?: Partial<Settings>;
  /** Profiles to start with: partial profiles over a made-up default. */
  profiles?: Partial<Profile>[];
  library?: Partial<Library>;
  os?: "linux" | "windows" | "macos";
  /** Builds installed per engine (default: one of each). */
  installed?: { camouwolf?: boolean; camoucat?: boolean };
  proxies?: Partial<ProxyEntry>[];
  logs?: LogEntry[];
  cookies?: Record<string, Cookie[]>;
  /** How long a browser download takes (ms). */
  installDelayMs?: number;
  /** Browser downloads fail with this message. */
  failInstall?: string;
  /** An app update on the feed; null: no feed configured; absent: up to date. */
  update?: { version: string; notes: string } | null | false;
  /** What the open/save file dialogs answer. */
  dialogPath?: string | null;
  /** AI agent chats, and the questions and take-overs open in them. */
  chats?: Chat[];
  handoff?: Partial<Handoff>;
}

export interface State {
  settings: Settings;
  appInfo: AppInfo;
  profiles: Profile[];
  library: Library;
  installed: { camouwolf: boolean; camoucat: boolean };
  proxies: ProxyEntry[];
  logs: LogEntry[];
  cookies: Record<string, Cookie[]>;
  history: Record<string, HistoryEntry[]>;
  installDelayMs: number;
  failInstall: string | null;
  update: { version: string; notes: string } | null | false;
  dialogPath: string | null;
  recipes: Recipe[];
  chats: Chat[];
  handoff: Handoff;
  nextId: number;
}

export function defaultSettings(): Settings {
  return {
    language: "vi",
    theme: "system",
    accentColor: "#6d5efc",
    uiScale: 1,
    soundEnabled: false,
    soundVolume: 0.5,
    closeToTray: true,
    showTrayIcon: true,
    launchAtLogin: false,
    startMinimized: true,
    checkUpdatesOnStart: false,
    updateEndpoint: "",
    updatePubkey: "",
    shortcuts: {},
    onboardingDone: true,
    dismissedTips: [],
    showTips: false,
    lastSeenVersion: "0.1.0",
    logLevel: "info",
    logRetentionDays: 14,
    askProfileForLinks: true,
    defaultLinkProfile: null,
    sidebarCollapsed: false,
    defaultEngine: "camouwolf",
    defaultBrowserVersions: {},
    checkBrowserUpdates: false,
    autoUpdateBrowsers: false,
    includePrerelease: false,
    removeOldBrowsers: false,
    telemetryEnabled: false,
    hiddenVirtualDisplay: true,
    geoipSource: "",
    autoUpdateGeoip: false,
    nodePath: "",
    githubToken: "",
    trashRetentionDays: 30,
    launchParallel: 3,
    requireProxy: false,
    apiEnabled: false,
    apiPort: 50325,
    apiToken: "",
    mcpEnabled: true,
    proxyCheckStun: "",
  };
}

const NOW = "2026-12-01T08:00:00Z";

export function profileSettingsDefaults(): ProfileSettings {
  return {
    name: "",
    engine: "camouwolf",
    browserVersion: null,
    os: "auto",
    groupId: null,
    tags: [],
    statusId: null,
    notes: "",
    proxy: {
      kind: "none",
      host: "",
      port: 0,
      username: "",
      password: "",
      proxyId: null,
      config: "",
      certificates: [],
      bypass: [],
      rotateEveryMin: 0,
      rotateGroup: null,
      rotateLink: false,
    },
    locale: { mode: "auto", value: "" },
    timezone: { mode: "auto", value: "" },
    geolocation: { mode: "auto", latitude: 0, longitude: 0, accuracy: 100 },
    startUrls: [],
    fingerprintOptions: {},
    ephemeral: false,
    clearOnClose: { cookies: false, history: false, cache: false, siteData: false, sessions: false, downloads: false },
    extensions: [],
  };
}

export function makeProfile(id: string, over: Partial<Profile>, order: number): Profile {
  const base = profileSettingsDefaults();
  const os = over.os ?? "windows";
  const engine = over.engine ?? base.engine;
  return {
    ...base,
    id,
    name: `Profile ${order}`,
    os,
    fingerprint: {
      engine,
      os,
      browser: engine === "camouwolf" ? "Chrome 146" : "Firefox 150",
      userAgent: "Mozilla/5.0 (fake)",
      platform: os === "windows" ? "Win32" : os === "macos" ? "MacIntel" : "Linux x86_64",
      screen: { width: 1920, height: 1080 },
      window: { width: 1600, height: 900 },
      devicePixelRatio: 1,
      gpu: { vendor: "Google Inc. (NVIDIA)", renderer: "ANGLE (NVIDIA GeForce RTX 3060)" },
      cores: 8,
      memory: 8,
      languages: ["en-US", "en"],
      timezone: null,
      generatedAt: NOW,
      size: 4096,
    },
    totp: [],
    lock: null,
    pinned: false,
    order,
    createdAt: NOW,
    updatedAt: NOW,
    lastOpenedAt: null,
    openCount: 0,
    runSeconds: 0,
    trafficRequests: 0,
    trafficBytes: 0,
    deletedAt: null,
    previousEngine: null,
    locked: false,
    sealed: false,
    running: false,
    run: null,
    busy: false,
    dataSealed: false,
    screenshotAt: null,
    ...over,
    engine,
  };
}

export function initialState(o: FakeOptions): State {
  const os = o.os ?? "linux";
  const profiles = (o.profiles ?? []).map((p, i) => makeProfile(p.id ?? `p${i + 1}`, p, i + 1));
  return {
    settings: { ...defaultSettings(), ...o.settings },
    appInfo: {
      name: "Camou Manager",
      version: "0.1.0",
      os,
      arch: "x86_64",
      portable: false,
      startedHidden: false,
      paths: {
        portable: false,
        root: "/home/test/.local/share/dev.camoumanager.desktop",
        settingsFile: "/home/test/.local/share/dev.camoumanager.desktop/settings.json",
        logsDir: "/home/test/.local/share/dev.camoumanager.desktop/logs",
        profilesDir: "/home/test/.local/share/dev.camoumanager.desktop/profiles",
        browsersDir: "/home/test/.local/share/dev.camoumanager.desktop/browsers",
        cacheDir: "/home/test/.cache/dev.camoumanager.desktop",
        tempDir: "/tmp/camou",
      },
    },
    profiles,
    library: { groups: [], statuses: [], tags: [], templates: [], ...o.library },
    installed: { camouwolf: true, camoucat: true, ...o.installed },
    proxies: (o.proxies ?? []).map((p, i) => makeProxy(p.id ?? `x${i + 1}`, p, i)),
    logs: o.logs ?? [],
    cookies: o.cookies ?? {},
    history: {},
    installDelayMs: o.installDelayMs ?? 150,
    failInstall: o.failInstall ?? null,
    update: o.update === undefined ? false : o.update,
    dialogPath: o.dialogPath ?? null,
    recipes: [],
    chats: o.chats ?? [],
    handoff: { questions: [], holds: [], driving: {}, ...o.handoff },
    nextId: profiles.length + 1,
  };
}

export function makeProxy(id: string, over: Partial<ProxyEntry>, order: number): ProxyEntry {
  return {
    name: "",
    kind: "http",
    host: "203.0.113.10",
    port: 8080,
    username: "",
    password: "",
    group: "",
    tags: [],
    notes: "",
    rotateUrl: "",
    config: "",
    check: null,
    createdAt: NOW,
    order,
    uses: 0,
    ...over,
    // A new entry comes with no id of its own ({id: undefined} must not erase the one given).
    id: over.id || id,
  };
}
