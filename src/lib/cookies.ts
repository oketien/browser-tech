/**
 * Cookies, site storage and the cookie robot (group G) as the window sees
 * them. Rust decides where each call goes (the running browser, or the
 * closed profile's data folder); the engine does the reading and writing.
 */
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import i18n from "@/lib/i18n";

export type SameSite = "Strict" | "Lax" | "None";

export interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Seconds since 1970; -1: a session cookie. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: SameSite;
  /** A closed profile's session cookie, waiting to be added at its next launch. */
  queued?: boolean;
}

export type CookieKey = Pick<Cookie, "name" | "domain" | "path">;

export interface CookieList {
  cookies: Cookie[];
  /** Read from the running browser (true) or the data folder. */
  live: boolean;
  warnings: string[];
}

export interface WriteResult {
  set: number;
  removed: number;
  failed: number;
  queued: number;
  live: boolean;
}

export interface CookieChange {
  set?: Cookie[];
  remove?: CookieKey[];
  /** "all", "expired", or domains (with their subdomains). */
  clear?: "all" | "expired" | string[] | null;
}

export interface SiteState {
  id: string;
  state: "in" | "expired";
  expires: number;
}

export interface CheckRow {
  id: string;
  error?: string;
  total?: number;
  expired?: number;
  soon?: number;
  session?: number;
  domains?: number;
  sites?: SiteState[];
  live?: boolean;
}

export interface Site {
  id: string;
  name: string;
  domains: string[];
}

export type CookieFormat = "json" | "netscape";

function engineCall<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return invoke<T>("engine_call", { method, params });
}

export const cookiesApi = {
  list: (id: string, expired = true) => invoke<CookieList>("cookies_list", { id, expired }),
  write: (id: string, change: CookieChange) => invoke<WriteResult>("cookies_write", { id, change }),
  copy: (input: { from: string; to: string[]; domains?: string[]; cookies?: CookieKey[]; replace?: boolean }) =>
    invoke<{ count: number; results: { id: string; ok: boolean; set?: number; failed?: number; error?: string }[] }>("cookies_copy", { input }),
  check: (ids: string[], soonDays: number) => invoke<CheckRow[]>("cookies_check", { ids, soonDays }),
  exportFile: (id: string, cookies: Cookie[] | null, format: CookieFormat, path: string) =>
    invoke<number>("cookies_export_file", { id, cookies, format, path }),
  exportMany: (ids: string[], format: CookieFormat, dir: string) =>
    invoke<{ written: { id: string; file: string; count: number }[]; failed: { id: string; error: string }[] }>("cookies_export_many", {
      ids,
      format,
      dir,
    }),
  parse: (text: string) => engineCall<Cookie[]>("transfer.parseCookies", { text }),
  format: (cookies: Cookie[], format: CookieFormat) => engineCall<{ text: string }>("cookies.format", { cookies, format }),
  sites: () => engineCall<Site[]>("cookies.sites"),
};

/* ------------------------------------------------------------ site storage */

export interface OriginInfo {
  origin: string;
  local: number | null;
  idb: string[] | null;
  bytes: number;
}

export interface StoreInfo {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  count: number;
  indexes: { name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }[];
}

export interface Database {
  name: string;
  version: number;
  stores: StoreInfo[];
}

export interface IdbRecord {
  key: unknown;
  value: unknown;
}

export const storageApi = {
  origins: (id: string) => invoke<{ origins: OriginInfo[]; live: boolean }>("storage_origins", { id }),
  localGet: (id: string, origin: string) => invoke<{ items: { key: string; value: string }[]; live: boolean }>("storage_local_get", { id, origin }),
  localSet: (id: string, origin: string, change: { set?: Record<string, string>; remove?: string[]; clear?: boolean }) =>
    invoke<{ count: number }>("storage_call", { id, method: "localSet", params: { origin, ...change } }),
  idbList: (id: string, origin: string) => invoke<{ databases: Database[] }>("storage_call", { id, method: "idbList", params: { origin } }),
  idbRead: (id: string, origin: string, db: string, store: string, offset: number, limit: number) =>
    invoke<{ total: number; records: IdbRecord[] }>("storage_call", { id, method: "idbRead", params: { origin, db, store, offset, limit } }),
  idbWrite: (
    id: string,
    origin: string,
    db: string,
    change: { store?: string; put?: IdbRecord[]; delete?: unknown[]; clear?: boolean; deleteDatabase?: boolean },
  ) => invoke<{ ok: true }>("storage_call", { id, method: "idbWrite", params: { origin, db, ...change } }),
};

/* ------------------------------------------------------------ robot */

export interface Schedule {
  kind: "manual" | "interval" | "daily";
  everyMinutes: number;
  at: string;
  days: number[];
}

export interface RunSummary {
  startedAt: string | null;
  finishedAt: string | null;
  profiles: number;
  ok: number;
  failed: number;
  visited: number;
  cancelled: boolean;
}

export interface RobotTask {
  id: string;
  name: string;
  enabled: boolean;
  profileIds: string[];
  groupIds: string[];
  urls: string[];
  pages: number;
  dwellMin: number;
  dwellMax: number;
  scroll: boolean;
  clickLinks: boolean;
  headless: boolean;
  concurrency: number;
  schedule: Schedule;
  lastRunAt: string | null;
  nextRunAt: string | null;
  last: RunSummary | null;
  /** While it runs: what each profile is doing. */
  running?: Record<string, "waiting" | "opening" | "browsing" | "closing" | "done">;
}

export interface RobotEntry {
  taskId: string;
  taskName: string;
  profileId: string;
  profileName: string;
  startedAt: string | null;
  finishedAt: string | null;
  visited: number;
  failed: { url: string; error: string }[];
  error: string | null;
  cancelled: boolean;
}

export const NEW_TASK: RobotTask = {
  id: "",
  name: "",
  enabled: true,
  profileIds: [],
  groupIds: [],
  urls: [],
  pages: 5,
  dwellMin: 20,
  dwellMax: 60,
  scroll: true,
  clickLinks: true,
  headless: true,
  concurrency: 2,
  schedule: { kind: "manual", everyMinutes: 240, at: "09:00", days: [] },
  lastRunAt: null,
  nextRunAt: null,
  last: null,
};

export const robotApi = {
  list: () => invoke<{ tasks: RobotTask[] }>("robot_list"),
  save: (task: RobotTask) => invoke<RobotTask>("robot_save", { task }),
  remove: (id: string) => invoke<void>("robot_delete", { id }),
  setEnabled: (id: string, enabled: boolean) => invoke<void>("robot_set_enabled", { id, enabled }),
  start: (id: string) => invoke<void>("robot_start", { id }),
  stop: (id: string) => invoke<void>("robot_stop", { id }),
  log: (limit = 200) => invoke<RobotEntry[]>("robot_log", { limit }),
  clearLog: () => invoke<void>("robot_clear_log"),
};

/** Site lists to start a task from. */
export const SITE_PRESETS: { id: string; urls: string[] }[] = [
  {
    id: "newsVn",
    urls: ["vnexpress.net", "dantri.com.vn", "tuoitre.vn", "thanhnien.vn", "vietnamnet.vn", "znews.vn", "kenh14.vn", "cafef.vn"],
  },
  {
    id: "global",
    urls: ["en.wikipedia.org", "www.bbc.com", "edition.cnn.com", "www.reddit.com", "medium.com", "stackoverflow.com", "www.youtube.com", "www.imdb.com"],
  },
  { id: "shopping", urls: ["shopee.vn", "www.lazada.vn", "tiki.vn", "www.amazon.com", "www.ebay.com", "www.etsy.com"] },
  { id: "social", urls: ["www.facebook.com", "www.instagram.com", "www.tiktok.com", "x.com", "www.pinterest.com"] },
];

/* ------------------------------------------------------------ helpers */

export type CookieStatus = "session" | "expired" | "soon" | "valid";

export function statusOf(c: Cookie, soonDays = 7, now = Date.now() / 1000): CookieStatus {
  if (c.expires <= 0) return "session";
  if (c.expires <= now) return "expired";
  if (c.expires <= now + soonDays * 86400) return "soon";
  return "valid";
}

export const keyOf = (c: CookieKey) => `${c.domain.toLowerCase()}\n${c.path}\n${c.name}`;
export const bareDomain = (d: string) => d.replace(/^\./, "").toLowerCase();

/** "in 3 days", "2 hours ago": an expiry next to now. */
export function relative(seconds: number, now = Date.now() / 1000): string {
  const diff = seconds - now;
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat(i18n.language, { numeric: "always" });
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 365 * 86400],
    ["month", 30 * 86400],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
  ];
  // A year less a few seconds still reads "in 1 year".
  for (const [unit, size] of units) if (abs >= size * 0.98) return rtf.format(Math.round(diff / size), unit);
  return rtf.format(Math.round(diff), "second");
}

export function dateOf(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString(i18n.language, { dateStyle: "medium", timeStyle: "short" });
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** The sign-in check's results stay while the window moves between tabs. */
export const useCookieCheck = create<{ rows: Record<string, CheckRow>; at: number | null; running: boolean }>(() => ({
  rows: {},
  at: null,
  running: false,
}));
