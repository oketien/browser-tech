/**
 * Profiles and their library (groups, statuses, tags, templates) as the
 * window sees them. The Rust side owns the data and sends changes as events;
 * this store mirrors it and holds what only the window cares about
 * (selection, filters, the open dialogs).
 */
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import i18n, { locale } from "@/lib/i18n";
import { type EngineId, errorMessage, on } from "@/lib/ipc";
import { useApp } from "@/lib/store";

/* ------------------------------------------------------------ types */

export type TargetOs = "windows" | "macos" | "linux";
export type ProxyKind = "none" | "http" | "https" | "socks4" | "socks5" | TunnelKind;
/** Run by the engine from `config`: a V2Ray-family or Hysteria2 link (Xray), or a WireGuard/AmneziaWG .conf. */
export type TunnelKind = "xray" | "wireguard" | "amneziawg";
export const TUNNEL_KINDS: TunnelKind[] = ["xray", "wireguard", "amneziawg"];
export const isTunnel = (k: string): k is TunnelKind => (TUNNEL_KINDS as string[]).includes(k);
/** Share links Xray runs. */
export const SHARE_LINK = /^(vmess|vless|trojan|ss|hysteria2|hy2):\/\//i;
export type ClearKind = "cookies" | "history" | "cache" | "siteData" | "sessions" | "downloads";

export interface ProxySettings {
  kind: ProxyKind;
  host: string;
  port: number;
  username: string;
  password: string;
  proxyId: string | null;
  /** A tunnel's link or config. */
  config: string;
  /** CA certificates (PEM) the browser trusts. */
  certificates: string[];
  /** Hosts that skip the proxy. */
  bypass: string[];
  /** Change the exit every so many minutes while open (0: by hand only). */
  rotateEveryMin: number;
  /** Rotate through the library proxies of this group. */
  rotateGroup: string | null;
  /** Call the library proxy's change-IP link. */
  rotateLink: boolean;
}

export const NO_PROXY: ProxySettings = {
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
};

export interface AutoValue {
  mode: "auto" | "manual";
  value: string;
}

export interface Geolocation {
  mode: "auto" | "manual" | "block";
  latitude: number;
  longitude: number;
  accuracy: number;
}

export type ClearOnClose = Record<ClearKind, boolean>;

export interface ProfileSettings {
  name: string;
  engine: EngineId;
  browserVersion: string | null;
  os: TargetOs | "auto";
  groupId: string | null;
  tags: string[];
  statusId: string | null;
  notes: string;
  proxy: ProxySettings;
  locale: AutoValue;
  timezone: AutoValue;
  geolocation: Geolocation;
  startUrls: string[];
  fingerprintOptions: Record<string, unknown>;
  ephemeral: boolean;
  clearOnClose: ClearOnClose;
  /** Extension library ids (the group's load too). */
  extensions: string[];
  /** Meant to run without a proxy: the launch guard (Settings › requireProxy) lets it open on the real IP. */
  allowDirect?: boolean;
}

export interface CheckIssue {
  level: "error" | "warn" | "info";
  code: string;
  params?: Record<string, string | number>;
}

export interface CheckReport {
  issues: CheckIssue[];
  ip: { ip: string; timezone?: string; locale?: string; region?: string | null } | null;
}

/** What the fingerprint form keeps in a profile's fingerprintOptions. */
export interface FingerprintOptions {
  screen?: { minWidth?: number | null; maxWidth?: number | null; minHeight?: number | null; maxHeight?: number | null } | null;
  cpu?: { manufacturer?: string } | null;
  /** Camouwolf: an exact core count for the draw. */
  cores?: number | null;
  /** A GPU from fingerprint.gpus for the profile's one OS: the draw is a machine with it. */
  gpu?: { vendor: string; renderer: string } | null;
  /** Camoucat: draw with fpgen, or use a real device. */
  source?: "random" | "preset";
  preset?: { os: string; index: number } | null;
  /** Parts a regenerate keeps. */
  keep?: string[];
  /** camoucore config keys set by hand. */
  overrides?: Record<string, unknown>;
  blockWebrtc?: boolean;
  blockImages?: boolean;
  blockWebgl?: boolean;
  /** null: camoucore decides. */
  canvasNoise?: boolean | null;
  passthrough?: boolean;
  askDownload?: boolean;
  /** uBlock Origin (on unless false). */
  adblock?: boolean;
  /** DNS over HTTPS resolver URL; empty: the system's. */
  doh?: string;
  /** Human-like mouse and typing for automation. */
  humanize?: boolean;
  /** Camouwolf: a DevTools port on 127.0.0.1 for Puppeteer. */
  remoteDebugging?: boolean;
  window?: { x: number; y: number; width: number; height: number } | null;
  /** Extensions may open tabs of their own (on unless false). */
  addonTabs?: boolean;
  /** Ignore Cross-Origin-Opener-Policy (clicks in cross-origin iframes such as Turnstile). */
  disableCoop?: boolean;
  /** Camouwolf: show where automation clicks. */
  showCursor?: boolean;
  /** The profile's own browser switches (null: cleared). */
  extraArgs?: string[] | null;
  /** The profile's own browser preferences (sent whole; null: cleared). */
  extraPrefs?: Record<string, unknown> | null;
  /** Camoucat: font families a page can find, beside its own (null: none). */
  fonts?: string[] | null;
  /** Report only `fonts`, without the identity's own. */
  customFontsOnly?: boolean;
  /** Camoucat: the display's ICC colour profile (null: the browser's own). */
  displayProfile?: { name: string; data: string } | null;
}

export type RunState = "starting" | "running" | "unresponsive" | "closing";

export interface FingerprintSummary {
  engine: EngineId;
  os: TargetOs;
  browser: string;
  userAgent: string;
  platform: string;
  screen: { width: number; height: number };
  window: { width: number; height: number };
  devicePixelRatio: number | null;
  gpu: { vendor: string; renderer: string };
  cores: number | null;
  memory: number | null;
  languages: string[];
  timezone: string | null;
  generatedAt: string;
  size: number;
}

export interface TotpInfo {
  id: string;
  label: string;
  issuer: string;
  algorithm: string;
  digits: number;
  period: number;
}

export interface Profile extends Omit<ProfileSettings, "os"> {
  id: string;
  os: TargetOs;
  fingerprint: FingerprintSummary | null;
  totp: TotpInfo[];
  lock: { hint: string; encryptData: boolean } | null;
  pinned: boolean;
  order: number;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
  openCount: number;
  runSeconds: number;
  trafficRequests: number;
  trafficBytes: number;
  deletedAt: string | null;
  previousEngine: string | null;
  locked: boolean;
  sealed: boolean;
  running: boolean;
  /** Set while the browser is open: starting, running, unresponsive or closing. */
  run: { state: RunState; startedAt: number } | null;
  busy: boolean;
  dataSealed: boolean;
  screenshotAt: string | null;
  /** The sync team it is shared in (J2); absent: this account's own. */
  team?: string | null;
}

export interface Bookmark {
  id: string;
  title: string;
  url: string;
  folder: string;
}

export interface Group {
  id: string;
  name: string;
  color: string;
  order: number;
  bookmarks: Bookmark[];
  extensions: string[];
  /** Its profiles may open without a proxy while the launch guard is on. */
  allowDirect?: boolean;
  createdAt: string;
  /** A team's folder (J2); absent: this account's own group. */
  team?: string | null;
}

export interface Status {
  id: string;
  name: string;
  color: string;
  order: number;
}

export interface Tag {
  name: string;
  color: string;
}

export interface Template {
  id: string;
  name: string;
  settings: ProfileSettings;
  count: number;
  namePattern: string;
  createdAt: string;
  updatedAt: string;
}

export interface Library {
  groups: Group[];
  statuses: Status[];
  tags: Tag[];
  templates: Template[];
}

export interface JobResult {
  jobId: string;
  ids: string[];
  failed: number;
  cancelled: boolean;
  error: string | null;
}

export interface BulkResult {
  updated: string[];
  skipped: string[];
}

export interface JobEvent {
  jobId: string;
  kind: "create" | "clone" | "import" | "profiles" | "backup";
  done: number;
  total: number;
  failed: number;
  finished?: boolean;
  cancelled?: boolean;
  error?: string | null;
}

export interface TotpCode {
  id: string;
  label: string;
  issuer: string;
  code: string;
  remaining: number;
  period: number;
}

export interface HistoryEntry {
  at: string;
  kind: string;
  detail?: Record<string, unknown>;
}

export interface ArchiveInfo {
  kind: "profiles" | "backup";
  createdAt: string;
  appVersion: string;
  includesData: boolean;
  includesSettings: boolean;
  profiles: { id: string; name: string; engine: EngineId; locked: boolean }[];
  encrypted: boolean;
  /** The libraries a backup holds: key ("proxies", "extensions", ...) -> items. */
  appData: Record<string, number>;
}

export interface ExportResult {
  path: string;
  profiles: number;
  bytes: number;
  /** Secrets still sealed with this computer's key (the key store was locked): only this computer reads them. */
  sealed: number;
}

/** Secrets that did not come along from a file (sealed by another computer's key). */
export interface Unopened {
  /** A profile's name, or a library's key ("proxies"). */
  name: string;
  /** "notes", "proxy", "totp" for a profile; "secrets" for a library. */
  fields: string[];
}

export interface ImportResult {
  ids: string[];
  failed: string[];
  skipped: string[];
  unopened: Unopened[];
}

export interface RestoreResult extends ImportResult {
  movedAside: string | null;
  settingsRestored: boolean;
  /** The libraries restored: key -> items brought in. */
  appData: Record<string, number>;
  appDataFailed: string[];
}

/** Keys of the libraries a backup carries besides the profiles, in the order shown. */
export const APP_DATA_KEYS = ["proxies", "extensions", "recipes", "tables", "tasks", "robots"] as const;

export interface DataUsage {
  total: number;
  sealed?: boolean;
  profileTotal?: number;
  cookies?: number;
  history?: number;
  cache?: number;
  siteData?: number;
  sessions?: number;
  downloads?: number;
}

export function defaultSettings(engine: EngineId = "camouwolf"): ProfileSettings {
  return {
    name: "",
    engine,
    browserVersion: null,
    os: "auto",
    groupId: null,
    tags: [],
    statusId: null,
    notes: "",
    proxy: { ...NO_PROXY },
    locale: { mode: "auto", value: "" },
    timezone: { mode: "auto", value: "" },
    geolocation: { mode: "auto", latitude: 0, longitude: 0, accuracy: 100 },
    startUrls: [],
    fingerprintOptions: {},
    ephemeral: false,
    clearOnClose: { cookies: false, history: false, cache: false, siteData: false, sessions: false, downloads: false },
    extensions: [],
    allowDirect: false,
  };
}

export function settingsOf(p: Profile): ProfileSettings {
  return {
    name: p.name,
    engine: p.engine,
    browserVersion: p.browserVersion,
    os: p.os,
    groupId: p.groupId,
    tags: [...p.tags],
    statusId: p.statusId,
    notes: p.notes,
    proxy: { ...NO_PROXY, ...p.proxy },
    locale: { ...p.locale },
    timezone: { ...p.timezone },
    geolocation: { ...p.geolocation },
    startUrls: [...p.startUrls],
    fingerprintOptions: { ...p.fingerprintOptions },
    ephemeral: p.ephemeral,
    clearOnClose: { ...p.clearOnClose },
    extensions: [...(p.extensions ?? [])],
    allowDirect: !!p.allowDirect,
  };
}

/* ------------------------------------------------------------ errors */

/** The code a profile command put in front of its error ("[locked] ..."). */
export function errorCode(e: unknown): string | null {
  const m = /^\[([a-z_]+)\]/.exec(errorMessage(e));
  return m ? m[1] : null;
}

/** Error text without the code. */
/** A date and time in the app's language. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" });
}

/** The message to show for an error: translated when its code has a fixed
 *  meaning (profiles.errors.<code>), else the backend's own words. */
export function errorText(e: unknown): string {
  const raw = errorMessage(e);
  const m = /^\[([a-z_]+)\]\s*/.exec(raw);
  if (!m) return raw;
  const message = raw.slice(m[0].length);
  const key = `profiles.errors.${m[1]}`;
  return i18n.exists(key) ? (i18n.t(key, { message }) as string) : message;
}

/** What an import or restore could not bring along, in a sentence:
 *  "Shop 1 (notes, proxy login); proxy library (passwords and keys)". */
export function unopenedText(list: Unopened[]): string {
  return list
    .map((u) => {
      const name = u.fields.includes("secrets") ? (i18n.t(`profiles.backup.data.${u.name}`, { defaultValue: u.name }) as string) : u.name;
      const what = u.fields.map((f) => i18n.t(`profiles.import.unopenedField.${f}`, { defaultValue: f }) as string).join(", ");
      return `${name} (${what})`;
    })
    .join("; ");
}

/* ------------------------------------------------------------ api */

/** A browser profile on this machine that can be imported. */
export interface ImportSource {
  key: string;
  browser: "chrome" | "edge" | "brave" | "chromium" | "firefox";
  family: "chromium" | "firefox";
  name: string;
  dir: string;
  profile: string;
  cookies: boolean;
  bookmarks: boolean;
  /** Saved passwords are there. */
  logins?: boolean;
}

/** Why saved passwords were skipped (engine logins.ts). */
export type LoginSkipReason = "v20" | "keyring" | "keyring_locked" | "primary_password" | "undecryptable" | "unsupported";

export interface ImportBrowserResult {
  key: string;
  name?: string;
  id?: string;
  cookies?: number;
  bookmarks?: number;
  warnings?: string[];
  error?: string;
  /** Saved passwords written into the new profile (counts only; when asked for). */
  logins?: number;
  loginsSkipped?: number;
  loginsReasons?: Partial<Record<LoginSkipReason, number>>;
  /** "[code] message" when the passwords could not be imported at all. */
  loginsError?: string;
}

export interface ImportPreviewRow {
  row: number;
  name: string;
  proxy: string | null;
  cookies: number;
  group: string;
  tags: string[];
  os: string;
  engine: EngineId;
  problems: string[];
}

export const profilesApi = {
  list: () => invoke<Profile[]>("profiles_list"),
  library: () => invoke<Library>("library_get"),
  create: (input: {
    settings: ProfileSettings;
    count: number;
    namePattern: string;
    startNumber: number;
    password?: string | null;
    passwordHint?: string;
    encryptData?: boolean;
    jobId?: string;
  }) => invoke<JobResult>("profiles_create", { input }),
  cancelJob: (jobId: string) => invoke<void>("profiles_cancel_job", { jobId }),
  update: (id: string, patch: Record<string, unknown>) => invoke<Profile>("profiles_update", { id, patch }),
  bulkUpdate: (ids: string[], patch: { set: Record<string, unknown>; tagsAdd?: string[]; tagsRemove?: string[] }) =>
    invoke<BulkResult>("profiles_bulk_update", { ids, patch }),
  reorder: (ids: string[]) => invoke<void>("profiles_reorder", { ids }),
  clone: (input: { id: string; count: number; namePattern: string; copyData: boolean; newFingerprint: boolean; jobId?: string }) =>
    invoke<JobResult>("profiles_clone", { input }),
  regenerate: (ids: string[], os?: TargetOs | null) => invoke<BulkResult>("profiles_regenerate", { ids, os: os ?? null }),
  switchEngine: (ids: string[], engine: EngineId, version: string | null) =>
    invoke<BulkResult>("profiles_switch_engine", { ids, engine, version }),
  trash: (ids: string[]) => invoke<BulkResult>("profiles_trash", { ids }),
  restore: (ids: string[]) => invoke<BulkResult>("profiles_restore", { ids }),
  remove: (ids: string[]) => invoke<BulkResult>("profiles_delete", { ids }),
  emptyTrash: () => invoke<BulkResult>("profiles_empty_trash"),
  unlock: (id: string, password: string) => invoke<Profile>("profiles_unlock", { id, password }),
  lock: (ids: string[]) => invoke<void>("profiles_lock", { ids }),
  lockAll: () => invoke<void>("profiles_lock_all"),
  setPassword: (input: { id: string; current?: string | null; password: string | null; hint: string; encryptData: boolean }) =>
    invoke<Profile>("profiles_set_password", { input }),
  totpAdd: (id: string, input: string, label: string) => invoke<Profile>("profiles_totp_add", { id, input, label }),
  totpRemove: (id: string, entry: string) => invoke<Profile>("profiles_totp_remove", { id, entry }),
  totpCodes: (id: string) => invoke<TotpCode[]>("profiles_totp_codes", { id }),
  history: (id: string, limit?: number) => invoke<HistoryEntry[]>("profiles_history", { id, limit }),
  screenshot: (id: string) => invoke<string | null>("profiles_screenshot", { id }),
  launch: (id: string) => invoke<Profile>("profile_launch", { id }),
  launchMany: (ids: string[], parallel?: number) =>
    invoke<{ id: string; ok: boolean; error?: string }[]>("profiles_launch_many", { ids, parallel }),
  close: (id: string) => invoke<void>("profile_close", { id }),
  closeMany: (ids: string[]) => invoke<void>("profiles_close_many", { ids }),
  kill: (id: string) => invoke<void>("profile_kill", { id }),
  check: (id: string, lookup: boolean) => invoke<CheckReport>("profile_check", { id, lookup }),
  control: <T = unknown>(id: string, action: "openUrl" | "tabs" | "tabAction" | "screenshot" | "setWindow" | "traffic" | "rotate", params?: Record<string, unknown>) =>
    invoke<T>("profile_control", { id, action, params }),
  dataUsage: (id: string) => invoke<DataUsage>("profiles_data_usage", { id }),
  clearData: (id: string, kinds: ClearKind[]) => invoke<{ freed: number; removed: number }>("profiles_clear_data", { id, kinds }),
  usingBuild: (engine: EngineId, build: string) => invoke<string[]>("profiles_using_build", { engine, build }),
  folder: (id: string) => invoke<string>("profiles_folder", { id }),
  exportFile: (input: { ids: string[]; path: string; password?: string | null; includeData: boolean }) =>
    invoke<ExportResult>("profiles_export", { input }),
  backup: (input: { path: string; password?: string | null; includeData: boolean; includeSettings: boolean }) =>
    invoke<ExportResult>("profiles_backup", { input }),
  inspectFile: (path: string, password?: string | null) => invoke<ArchiveInfo>("profiles_inspect_file", { path, password: password ?? null }),
  importSources: () => invoke<ImportSource[]>("profiles_import_sources"),
  importBrowsers: (input: { keys: string[]; engine: string; cookies: boolean; bookmarks: boolean; logins?: boolean; groupId: string | null; tags: string[] }) =>
    invoke<{ results: ImportBrowserResult[] }>("profiles_import_browsers", { input }),
  previewImportList: (path: string) => invoke<{ rows: ImportPreviewRow[]; total: number }>("profiles_preview_import_file", { path }),
  importList: (input: { path: string; engine: string; groupId: string | null; tags: string[] }) =>
    invoke<{ ids: string[]; failed: { row: number; error: string }[]; total: number }>("profiles_import_file", { input }),
  importFile: (input: { path: string; password?: string | null; only?: string[]; groupId?: string | null }) =>
    invoke<ImportResult>("profiles_import", { input }),
  restoreBackup: (input: { path: string; password?: string | null; replace: boolean; restoreSettings: boolean }) =>
    invoke<RestoreResult>("profiles_restore_backup", { input }),
  saveGroup: (input: { id?: string | null; name: string; color?: string; team?: string | null; allowDirect?: boolean }) =>
    invoke<Group>("groups_save", { input }),
  deleteGroup: (id: string, moveTo: string | null, trashProfiles: boolean) => invoke<void>("groups_delete", { id, moveTo, trashProfiles }),
  reorderGroups: (ids: string[]) => invoke<void>("groups_reorder", { ids }),
  setBookmarks: (id: string, bookmarks: Bookmark[]) => invoke<Group>("groups_set_bookmarks", { id, bookmarks }),
  saveStatus: (input: { id?: string | null; name: string; color: string }) => invoke<Status>("statuses_save", { input }),
  deleteStatus: (id: string) => invoke<void>("statuses_delete", { id }),
  reorderStatuses: (ids: string[]) => invoke<void>("statuses_reorder", { ids }),
  saveTag: (name: string, color: string, oldName?: string | null) => invoke<Tag>("tags_save", { name, color, oldName: oldName ?? null }),
  deleteTag: (name: string) => invoke<void>("tags_delete", { name }),
  saveTemplate: (input: { id?: string | null; name: string; settings: ProfileSettings; count?: number; namePattern?: string }) =>
    invoke<Template>("templates_save", { input }),
  deleteTemplate: (id: string) => invoke<void>("templates_delete", { id }),
  osTargets: () => invoke<Record<EngineId, TargetOs[]>>("fingerprint_os_targets"),
};

/* ------------------------------------------------------------ view */

/** Where the list is looking: everything, no group, a group, or the trash. */
export type Scope =
  | { kind: "all" }
  | { kind: "ungrouped" }
  | { kind: "group"; id: string }
  | { kind: "trash" }
  | { kind: "pinned" }
  /** A sync team's profiles (J2). */
  | { kind: "team"; id: string };

export type SortKey = "manual" | "name" | "createdAt" | "lastOpenedAt" | "updatedAt" | "openCount" | "engine" | "status" | "group";

export interface Filters {
  engines: EngineId[];
  oses: TargetOs[];
  statuses: string[];
  tags: string[];
  /** with: has a proxy; without: none. */
  proxy: "any" | "with" | "without";
  locked: "any" | "locked" | "unlocked";
}

export const EMPTY_FILTERS: Filters = { engines: [], oses: [], statuses: [], tags: [], proxy: "any", locked: "any" };

export const ALL_COLUMNS = [
  "name",
  "engine",
  "os",
  "group",
  "status",
  "tags",
  "proxy",
  "fingerprint",
  "notes",
  "lastOpenedAt",
  "createdAt",
  "openCount",
] as const;
export type ColumnId = (typeof ALL_COLUMNS)[number];
export const DEFAULT_COLUMNS: ColumnId[] = ["name", "engine", "os", "group", "status", "tags", "proxy", "lastOpenedAt"];

export interface TablePrefs {
  columns: ColumnId[];
  sort: SortKey;
  desc: boolean;
}

export function tablePrefs(): TablePrefs {
  const raw = (useApp.getState().settings as unknown as { profileTable?: Partial<TablePrefs> } | null)?.profileTable;
  const columns = (raw?.columns ?? DEFAULT_COLUMNS).filter((c): c is ColumnId => (ALL_COLUMNS as readonly string[]).includes(c));
  if (!columns.includes("name")) columns.unshift("name");
  return { columns, sort: raw?.sort ?? "manual", desc: raw?.desc ?? false };
}

export function saveTablePrefs(patch: Partial<TablePrefs>): void {
  const next = { ...tablePrefs(), ...patch };
  void useApp.getState().updateSettings({ profileTable: next } as never);
}

export type Dialog =
  | { kind: "create"; template?: Template | null; duplicateOf?: Profile | null }
  | { kind: "edit"; id: string; tab?: string }
  | { kind: "bulkEdit"; ids: string[] }
  | { kind: "clone"; id: string }
  | { kind: "unlock"; id: string; then?: () => void }
  | { kind: "password"; id: string }
  | { kind: "export"; ids: string[] }
  | { kind: "import"; path?: string }
  | { kind: "importOther" }
  | { kind: "assignProxies"; ids: string[] }
  | { kind: "assignExtensions"; ids: string[] }
  | { kind: "groupExtensions"; groupId: string }
  | { kind: "connectCode"; id: string }
  | { kind: "library"; tab: "groups" | "statuses" | "tags" | "templates" }
  | { kind: "bookmarks"; groupId: string }
  | { kind: "switchEngine"; ids: string[] }
  | { kind: "confirmDelete"; ids: string[] }
  | { kind: "deleteGroup"; id: string };

interface ProfilesState {
  loaded: boolean;
  profiles: Record<string, Profile>;
  library: Library;
  jobs: Record<string, JobEvent>;
  scope: Scope;
  search: string;
  filters: Filters;
  selected: string[];
  /** Last row clicked, for shift-click ranges. */
  anchor: string | null;
  detailsId: string | null;
  dialog: Dialog | null;

  refresh: () => Promise<void>;
  setScope: (scope: Scope) => void;
  setSearch: (search: string) => void;
  setFilters: (patch: Partial<Filters>) => void;
  setSelected: (ids: string[], anchor?: string | null) => void;
  setDetails: (id: string | null) => void;
  openDialog: (d: Dialog | null) => void;
}

export const useProfiles = create<ProfilesState>((set) => ({
  loaded: false,
  profiles: {},
  library: { groups: [], statuses: [], tags: [], templates: [] },
  jobs: {},
  scope: { kind: "all" },
  search: "",
  filters: EMPTY_FILTERS,
  selected: [],
  anchor: null,
  detailsId: null,
  dialog: null,

  refresh: async () => {
    try {
      const [list, library] = await Promise.all([profilesApi.list(), profilesApi.library()]);
      set({ profiles: Object.fromEntries(list.map((p) => [p.id, p])), library, loaded: true });
    } catch (e) {
      useApp.getState().toast("error", i18n.t("errors.generic", { message: errorText(e) }));
      set({ loaded: true });
    }
  },
  setScope: (scope) => set({ scope, selected: [], anchor: null }),
  setSearch: (search) => set({ search }),
  setFilters: (patch) => set((s) => ({ filters: { ...s.filters, ...patch } })),
  setSelected: (selected, anchor) => set((s) => ({ selected, anchor: anchor === undefined ? s.anchor : anchor })),
  setDetails: (detailsId) => set({ detailsId }),
  openDialog: (dialog) => set({ dialog }),
}));

/** Keep the store in step with the Rust side. */
export function subscribeProfileEvents(): () => void {
  const subs = [
    on<{ upserted: Profile[]; removed: string[]; reset?: boolean }>("profiles://changed", (e) => {
      useProfiles.setState((s) => {
        const profiles = e.reset ? {} : { ...s.profiles };
        for (const p of e.upserted) profiles[p.id] = p;
        for (const id of e.removed) delete profiles[id];
        const selected = s.selected.filter((id) => profiles[id]);
        return { profiles, selected, detailsId: s.detailsId && profiles[s.detailsId] ? s.detailsId : null };
      });
    }),
    on<Library>("library://changed", (library) => useProfiles.setState({ library })),
    on<{ kind: "crashed" | "unresponsive" | "geoip_missing" | "downgrade"; id: string; name: string; reason: string | null }>("profiles://notice", (e) => {
      if (e.kind === "geoip_missing") {
        toast("info", i18n.t("profiles.run.geoipMissing") as string);
        return;
      }
      if (e.kind === "downgrade") {
        // Opened with an older build than the one that ran it last (reason): allowed, but said once.
        toast("info", i18n.t("profiles.run.notice.downgrade", { name: e.name, from: e.reason ?? "" }) as string);
        return;
      }
      const msg = i18n.t(`profiles.run.notice.${e.kind}`, { name: e.name });
      if (e.kind === "unresponsive") {
        toast("error", msg as string, { label: i18n.t("profiles.run.kill") as string, run: () => void killProfile(e.id) });
      } else toast("error", msg as string);
    }),
    on<JobEvent>("profiles://job", (e) => {
      useProfiles.setState((s) => {
        const jobs = { ...s.jobs };
        if (e.finished) delete jobs[e.jobId];
        else jobs[e.jobId] = e;
        return { jobs };
      });
    }),
  ];
  void useProfiles.getState().refresh();
  return () => subs.forEach((p) => void p.then((f) => f()));
}

/* ------------------------------------------------------------ list logic */

function fold(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

function notesText(html: string): string {
  return html.replace(/<[^>]*>/g, " ");
}

export function inScope(p: Profile, scope: Scope): boolean {
  if (scope.kind === "trash") return p.deletedAt !== null;
  if (p.deletedAt !== null) return false;
  if (scope.kind === "ungrouped") return !p.groupId && !p.team;
  if (scope.kind === "group") return p.groupId === scope.id;
  if (scope.kind === "team") return p.team === scope.id;
  if (scope.kind === "pinned") return p.pinned;
  return true;
}

export function matches(p: Profile, search: string, f: Filters, lib: Library): boolean {
  if (f.engines.length && !f.engines.includes(p.engine)) return false;
  if (f.oses.length && !f.oses.includes(p.os)) return false;
  if (f.statuses.length && !f.statuses.includes(p.statusId ?? "")) return false;
  if (f.tags.length && !f.tags.every((t) => p.tags.some((x) => x.toLowerCase() === t.toLowerCase()))) return false;
  const hasProxy = p.proxy.kind !== "none" && (!!p.proxy.host || !!p.proxy.config);
  if (f.proxy === "with" && !hasProxy) return false;
  if (f.proxy === "without" && hasProxy) return false;
  if (f.locked === "locked" && !p.locked) return false;
  if (f.locked === "unlocked" && p.locked) return false;
  const q = fold(search.trim());
  if (!q) return true;
  const group = lib.groups.find((g) => g.id === p.groupId)?.name ?? "";
  const status = lib.statuses.find((s) => s.id === p.statusId)?.name ?? "";
  const hay = fold(
    [p.name, p.id, p.tags.join(" "), group, status, p.proxy.host, notesText(p.notes), p.fingerprint?.userAgent ?? "", p.engine, p.os].join(" "),
  );
  return q.split(/\s+/).every((word) => hay.includes(word));
}

export function sortProfiles(list: Profile[], key: SortKey, desc: boolean, lib: Library): Profile[] {
  const groupName = (p: Profile) => lib.groups.find((g) => g.id === p.groupId)?.name ?? "\uffff";
  const statusOrder = (p: Profile) => lib.statuses.find((s) => s.id === p.statusId)?.order ?? 1e9;
  const cmp = (a: Profile, b: Profile): number => {
    switch (key) {
      case "name":
        return a.name.localeCompare(b.name, locale(), { numeric: true, sensitivity: "base" });
      case "createdAt":
        return a.createdAt.localeCompare(b.createdAt);
      case "updatedAt":
        return a.updatedAt.localeCompare(b.updatedAt);
      case "lastOpenedAt":
        return (a.lastOpenedAt ?? "").localeCompare(b.lastOpenedAt ?? "");
      case "openCount":
        return a.openCount - b.openCount;
      case "engine":
        return a.engine.localeCompare(b.engine);
      case "status":
        return statusOrder(a) - statusOrder(b);
      case "group":
        return groupName(a).localeCompare(groupName(b));
      default:
        return a.order - b.order;
    }
  };
  const sorted = [...list].sort((a, b) => {
    // Pinned profiles stay on top whatever the sort.
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const c = cmp(a, b);
    return (desc ? -c : c) || a.order - b.order;
  });
  return sorted;
}

/* ------------------------------------------------------------ actions */

function toast(kind: "success" | "error" | "info", message: string, action?: { label: string; run: () => void }) {
  useApp.getState().toast(kind, message, action);
}

/** Run a profile command; a locked profile asks for its password, then retries. */
export async function withUnlock<T>(id: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch (e) {
    if (errorCode(e) === "locked") {
      return new Promise((resolve) => {
        useProfiles.getState().openDialog({
          kind: "unlock",
          id,
          then: () => {
            run()
              .then(resolve)
              .catch((err) => {
                toast("error", errorText(err));
                resolve(undefined);
              });
          },
        });
      });
    }
    if (errorCode(e) === "damaged") {
      // Repair (download again) is on the Browsers page.
      toast("error", errorText(e), { label: i18n.t("browsers.goRepair") as string, run: () => useApp.getState().navigate("browsers") });
      return undefined;
    }
    toast("error", errorText(e), launchFix(id, e));
    return undefined;
  }
}

/**
 * How the launch guard (Settings › requireProxy) sees a profile: "proxy" when
 * it has a proxy or VPN, "allowed" when it or its group may run direct,
 * "blocked" when it would not open. The core decides (launcher.rs); this
 * mirrors it for badges and counts. A locked profile hides its proxy: null.
 */
export function guardState(p: Profile, groups: Group[]): "proxy" | "allowed" | "blocked" | null {
  if (p.sealed) return null;
  const x = p.proxy;
  const hasProxy = !!x.proxyId || (x.kind !== "none" && !!(x.host.trim() || x.config?.trim()));
  // A bypass entry for every host ("*", "*.*", "*:443") sends sites around the proxy.
  const bypassAll = (x.bypass ?? []).some((b) => /^[*.]*\*[*.]*(:\d+)?$/.test(b.trim()));
  if (hasProxy && !bypassAll) return "proxy";
  if (p.allowDirect || groups.some((g) => g.id === p.groupId && g.allowDirect)) return "allowed";
  return "blocked";
}

/** A way to fix a refused launch from its toast: the launch guard's
 *  "no proxy" opens the profile's Proxy tab. */
export function launchFix(id: string, e: unknown): { label: string; run: () => void } | undefined {
  if (errorCode(e) !== "no_proxy") return undefined;
  return {
    label: i18n.t("profiles.guard.openProxy") as string,
    run: () => {
      const p = useProfiles.getState().profiles[id];
      if (!p) return;
      useApp.getState().navigate("profiles");
      useProfiles.getState().openDialog(p.sealed ? { kind: "unlock", id } : { kind: "edit", id, tab: "proxy" });
    },
  };
}

/* ------------------------------------------------------------ running */

/** Open profiles; a locked one asks for its password first. */
export async function openProfiles(ids: string[]): Promise<void> {
  const st = useProfiles.getState();
  const list = ids.map((id) => st.profiles[id]).filter((p): p is Profile => !!p && !p.deletedAt && !p.run);
  if (!list.length) return;
  if (list.length === 1) {
    const p = list[0];
    await withUnlock(p.id, () => profilesApi.launch(p.id));
    return;
  }
  // Locked ones are skipped in a bulk open: one password prompt per profile would block the rest.
  const sealed = list.filter((p) => p.sealed);
  const open = list.filter((p) => !p.sealed);
  const parallel = useApp.getState().settings?.launchParallel ?? 3;
  const results = open.length ? await profilesApi.launchMany(open.map((p) => p.id), parallel) : [];
  const failed = results.filter((r) => !r.ok);
  const opened = results.length - failed.length;
  if (opened) toast("success", i18n.t("profiles.run.openedMany", { count: opened }));
  if (sealed.length) toast("info", i18n.t("profiles.run.skippedLocked", { count: sealed.length }));
  for (const f of failed.slice(0, 3)) {
    toast("error", `${st.profiles[f.id]?.name ?? f.id}: ${errorText(f.error ?? "")}`, launchFix(f.id, f.error ?? ""));
  }
}

export async function closeProfiles(ids: string[]): Promise<void> {
  const st = useProfiles.getState();
  const running = ids.filter((id) => st.profiles[id]?.run);
  if (!running.length) return;
  try {
    if (running.length === 1) await profilesApi.close(running[0]);
    else await profilesApi.closeMany(running);
  } catch (e) {
    toast("error", errorText(e));
  }
}

/** Tile the open Camouwolf windows over the screen (Firefox has no window API). */
export async function arrangeWindows(ids?: string[]): Promise<void> {
  const st = useProfiles.getState();
  const list = Object.values(st.profiles).filter(
    (p) => p.run?.state === "running" && p.engine === "camouwolf" && (!ids || ids.includes(p.id)),
  );
  if (!list.length) {
    toast("info", i18n.t("profiles.run.arrangeNone") as string);
    return;
  }
  const W = window.screen.availWidth || 1920;
  const H = window.screen.availHeight || 1080;
  const left = (window.screen as unknown as { availLeft?: number }).availLeft ?? 0;
  const top = (window.screen as unknown as { availTop?: number }).availTop ?? 0;
  const cols = Math.ceil(Math.sqrt(list.length));
  const rows = Math.ceil(list.length / cols);
  const w = Math.max(400, Math.floor(W / cols));
  const h = Math.max(300, Math.floor(H / rows));
  await Promise.all(
    list.map((p, i) =>
      profilesApi
        .control(p.id, "setWindow", { bounds: { x: left + (i % cols) * w, y: top + Math.floor(i / cols) * h, width: w, height: h } })
        .catch(() => undefined),
    ),
  );
  const firefox = Object.values(st.profiles).filter((p) => p.run && p.engine === "camoucat").length;
  if (firefox) toast("info", i18n.t("profiles.run.arrangeFirefox", { count: firefox }) as string);
}

export async function killProfile(id: string): Promise<void> {
  try {
    await profilesApi.kill(id);
  } catch (e) {
    toast("error", errorText(e));
  }
}

export async function trashProfiles(ids: string[]): Promise<void> {
  try {
    const r = await profilesApi.trash(ids);
    const moved = r.updated;
    if (moved.length)
      toast("success", i18n.t("profiles.toast.trashed", { count: moved.length }), {
        label: i18n.t("common.undo"),
        run: () => void restoreProfiles(moved),
      });
    if (r.skipped.length) toast("info", i18n.t("profiles.toast.skippedBusy", { count: r.skipped.length }));
    useProfiles.getState().setSelected([]);
  } catch (e) {
    toast("error", errorText(e));
  }
}

export async function restoreProfiles(ids: string[]): Promise<void> {
  try {
    const r = await profilesApi.restore(ids);
    toast("success", i18n.t("profiles.toast.restored", { count: r.updated.length }));
    useProfiles.getState().setSelected([]);
  } catch (e) {
    toast("error", errorText(e));
  }
}

export async function deleteProfiles(ids: string[]): Promise<void> {
  try {
    const r = await profilesApi.remove(ids);
    toast("success", i18n.t("profiles.toast.deleted", { count: r.updated.length }));
    if (r.skipped.length) toast("info", i18n.t("profiles.toast.skippedBusy", { count: r.skipped.length }));
    useProfiles.getState().setSelected([]);
  } catch (e) {
    toast("error", errorText(e));
  }
}

export function profileName(id: string): string {
  return useProfiles.getState().profiles[id]?.name ?? id;
}

/** Parse what people paste as a proxy: URL, host:port:user:pass, user:pass@host:port. */
export function parseProxy(text: string): Partial<ProxySettings> | null {
  const s = text.trim();
  if (!s) return null;
  // Read by the engine (proxiesApi.describe) for its server and name.
  if (SHARE_LINK.test(s)) return { kind: "xray", config: s };
  const url = /^(https?|socks4a?|socks5h?|socks):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^:/]+|\[[^\]]+\]):(\d+)\/?$/i.exec(s);
  if (url) {
    const scheme = url[1].toLowerCase();
    const kind: ProxyKind = scheme.startsWith("socks4") ? "socks4" : scheme.startsWith("socks") ? "socks5" : scheme === "https" ? "https" : "http";
    return {
      kind,
      username: decodeURIComponent(url[2] ?? ""),
      password: decodeURIComponent(url[3] ?? ""),
      host: url[4].replace(/^\[|\]$/g, ""),
      port: Number(url[5]),
    };
  }
  const at = /^([^:@]+):([^@]*)@([^:]+):(\d+)$/.exec(s);
  if (at) return { kind: "http", username: at[1], password: at[2], host: at[3], port: Number(at[4]) };
  const parts = s.split(":");
  if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
    return { kind: "http", host: parts[0], port: Number(parts[1]), username: parts[2] ?? "", password: parts.slice(3).join(":") };
  }
  return null;
}

export function proxyLabel(p: ProxySettings): string {
  if (p.kind === "none" || !p.host) return "";
  return `${tunnelLabel(p) ?? p.kind}://${p.host}:${p.port}`;
}

/** VLESS, VMess, Trojan, Shadowsocks, Hysteria2, WireGuard or AmneziaWG; null for a plain proxy. */
export function tunnelLabel(p: { kind: string; config: string }): string | null {
  if (p.kind === "wireguard") return "WireGuard";
  if (p.kind === "amneziawg") return "AmneziaWG";
  if (p.kind !== "xray") return null;
  const scheme = /^([a-z0-9]+):\/\//i.exec(p.config.trim())?.[1]?.toLowerCase();
  return { vmess: "VMess", vless: "VLESS", trojan: "Trojan", ss: "Shadowsocks", hysteria2: "Hysteria2", hy2: "Hysteria2" }[scheme ?? ""] ?? "Xray";
}
