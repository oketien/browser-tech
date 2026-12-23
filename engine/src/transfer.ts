/**
 * Cookies and bookmarks out of a browser's data folder: a profile's own
 * (when it switches engine) or another browser's on this machine (import;
 * its saved passwords go through logins.ts, straight into the new profile).
 * Chromium encrypts cookie values with a key from the OS (or a fixed one
 * with --password-store=basic, as Camouwolf runs); Firefox keeps them plain.
 * They go back in through the browser itself (launch's importData), so each
 * engine encrypts them its own way.
 */
import { execFile } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import * as bookmarks from "./bookmarks.js";
import { DATA_DIR, TMP_DIR } from "./config.js";
import { RpcError } from "./errors.js";
import * as keyring from "./keyring.js";

const run = promisify(execFile);

export interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Seconds since 1970; -1 for a session cookie. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

export interface Harvest {
  cookies: Cookie[];
  bookmarks: bookmarks.Mark[];
  /** Why some could not be read: "cookies_v20", "cookies_keyring", "cookies_locked"... */
  warnings: string[];
}

/* ------------------------------------------------------------ helpers */

/** A copy of an SQLite file and its journal, so a running browser's lock does not matter. */
export function snapshot(file: string): { file: string; done: () => void } {
  const dir = fs.mkdtempSync(path.join(TMP_DIR, "read-"));
  const copy = path.join(dir, path.basename(file));
  fs.copyFileSync(file, copy);
  for (const ext of ["-wal", "-journal", "-shm"]) {
    if (fs.existsSync(file + ext)) fs.copyFileSync(file + ext, copy + ext);
  }
  return { file: copy, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function sameSiteOf(v: number): Cookie["sameSite"] {
  return v === 2 ? "Strict" : v === 0 ? "None" : "Lax";
}

export function live(c: Cookie): boolean {
  return c.expires === -1 || c.expires > Date.now() / 1000;
}

/**
 * The longest a cookie may live: browsers cap it at 400 days (RFC 6265bis).
 * Firefox does not cap a cookie handed to it from outside: it silently drops
 * one that ends later, so expiries are capped before a browser sees them.
 */
export const MAX_LIFETIME = 400 * 86400;

export function capped(c: Cookie, now = Date.now() / 1000): Cookie {
  const limit = Math.floor(now) + MAX_LIFETIME;
  return c.expires > limit ? { ...c, expires: limit } : c;
}

/* ------------------------------------------------------------ Firefox */

/** A profile folder's cookies; expired ones too when `all` (the cookie manager shows them). */
export function firefoxCookies(profileDir: string, warnings: string[] = [], all = false): Cookie[] {
  const file = path.join(profileDir, "cookies.sqlite");
  if (!fs.existsSync(file)) return [];
  let snap: ReturnType<typeof snapshot>;
  try {
    snap = snapshot(file);
  } catch {
    warnings.push("cookies_locked");
    return [];
  }
  try {
    const db = new DatabaseSync(snap.file, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT name, value, host, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes FROM moz_cookies")
        .all() as Record<string, unknown>[];
      return rows
        .filter((r) => !r.originAttributes) // containers and private windows stay where they are
        .map((r) => {
          let expiry = Number(r.expiry) || 0;
          if (expiry > 1e11) expiry = Math.floor(expiry / 1000); // newer Firefox counts milliseconds
          return {
            name: String(r.name ?? ""),
            value: String(r.value ?? ""),
            domain: String(r.host ?? ""),
            path: String(r.path ?? "/") || "/",
            expires: expiry > 0 ? expiry : -1,
            httpOnly: !!r.isHttpOnly,
            secure: !!r.isSecure,
            sameSite: sameSiteOf(Number(r.sameSite)),
          };
        })
        .filter((c) => all || live(c));
    } finally {
      db.close();
    }
  } finally {
    snap.done();
  }
}

/* ------------------------------------------------------------ Chromium */

export type ChromiumKind = "camouwolf" | "chrome" | "chromium" | "edge" | "brave";

export interface Keys {
  /** AES-128-CBC keys for v10 and v11 (Linux, macOS). */
  v10?: Buffer;
  v11?: Buffer;
  /** AES-256-GCM key (Windows). */
  gcm?: Buffer;
  /** Linux: why the keyring gave no v11 key (the values then stay unreadable). */
  keyring?: Exclude<keyring.Lookup["state"], "found">;
}

const MAC_SERVICE: Record<ChromiumKind, string> = {
  camouwolf: "",
  chrome: "Chrome Safe Storage",
  chromium: "Chromium Safe Storage",
  edge: "Microsoft Edge Safe Storage",
  brave: "Brave Safe Storage",
};

function cbcKey(password: string | Buffer, iterations: number): Buffer {
  return pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
}

/** Windows DPAPI for the current user, through PowerShell (the data travels on stdin, never in argv). */
async function dpapi(data: Buffer, op: "Protect" | "Unprotect"): Promise<Buffer> {
  const script =
    "Add-Type -AssemblyName System.Security;" +
    "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
    `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}($b,$null,'CurrentUser'))`;
  const child = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 20_000 });
  child.stdin?.end(data.toString("base64"));
  let out = "";
  child.stdout?.on("data", (d) => (out += d));
  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`DPAPI failed (${code})`))));
  });
  return Buffer.from(out.trim(), "base64");
}

export const dpapiProtect = (data: Buffer) => dpapi(data, "Protect");

/**
 * Keys looked up a moment ago, by browser and folder: an import reads the
 * cookies and then the saved passwords, and the keyring (or macOS Keychain)
 * should ask the person once, not twice. Only keys that were found are kept.
 */
const recentKeys = new Map<string, { keys: Keys; until: number }>();
const RECENT_MS = 2 * 60_000;

export async function keysFor(kind: ChromiumKind, userDataDir: string, warnings: string[]): Promise<Keys> {
  const cacheKey = `${kind}\n${userDataDir}`;
  const cached = recentKeys.get(cacheKey);
  if (cached && cached.until > Date.now()) return cached.keys;
  const keys = await lookupKeys(kind, userDataDir, warnings);
  const found = process.platform === "win32" ? !!keys.gcm : process.platform === "darwin" ? !!keys.v10 : !!keys.v11 && !keys.keyring;
  if (kind !== "camouwolf" && found) recentKeys.set(cacheKey, { keys, until: Date.now() + RECENT_MS });
  return keys;
}

async function lookupKeys(kind: ChromiumKind, userDataDir: string, warnings: string[]): Promise<Keys> {
  if (process.platform === "win32") {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(userDataDir, "Local State"), "utf8"));
      const enc = Buffer.from(String(state?.os_crypt?.encrypted_key ?? ""), "base64");
      if (enc.subarray(0, 5).toString() !== "DPAPI") throw new Error("no key");
      return { gcm: await dpapi(enc.subarray(5), "Unprotect") };
    } catch {
      warnings.push("cookies_key");
      return {};
    }
  }
  if (process.platform === "darwin") {
    if (kind === "camouwolf") return { v10: cbcKey("mock_password", 1003) }; // --use-mock-keychain
    try {
      // macOS asks the user to allow this once.
      const { stdout } = await run("security", ["find-generic-password", "-w", "-s", MAC_SERVICE[kind]], { timeout: 60_000 });
      return { v10: cbcKey(stdout.trim(), 1003) };
    } catch {
      warnings.push("cookies_keyring");
      return {};
    }
  }
  const keys: Keys = { v10: cbcKey("peanuts", 1) };
  if (kind !== "camouwolf") {
    // The desktop's keyring (Secret Service or KWallet) holds the v11 password.
    const found = await keyring.safeStorage(kind);
    if (found.password) keys.v11 = cbcKey(found.password, 1);
    else {
      // Chromium falls back to an empty password when the keyring gives none.
      keys.v11 = cbcKey("", 1);
      keys.keyring = found.state === "found" ? "missing" : found.state;
    }
  }
  return keys;
}

/** A Chromium-encrypted value: its text, null when the key does not open it, "v20" for Chrome's app-bound encryption. */
export function decrypt(enc: Buffer, keys: Keys, hostPrefix: boolean): string | null | "v20" {
  const tag = enc.subarray(0, 3).toString("latin1");
  let plain: Buffer;
  try {
    if (tag === "v20") return "v20";
    if (keys.gcm && tag === "v10") {
      const d = createDecipheriv("aes-256-gcm", keys.gcm, enc.subarray(3, 15));
      d.setAuthTag(enc.subarray(enc.length - 16));
      plain = Buffer.concat([d.update(enc.subarray(15, enc.length - 16)), d.final()]);
    } else if (tag === "v10" || tag === "v11") {
      const key = tag === "v10" ? keys.v10 : keys.v11;
      if (!key) return null;
      const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
      plain = Buffer.concat([d.update(enc.subarray(3)), d.final()]);
    } else {
      return null;
    }
  } catch {
    return null;
  }
  // Since cookie DB version 24 the value starts with SHA-256(host).
  if (hostPrefix) plain = plain.subarray(32);
  return plain.toString("utf8");
}

/** Chromium time, in seconds since 1601. */
function fromChromiumTime(v: unknown): number {
  const n = Number(v);
  if (!n) return -1;
  return Math.floor(n - 11644473600);
}

/** Where a Chromium profile keeps its cookies (Network/ since Chrome 96), if anywhere yet. */
export function chromiumCookieFile(userDataDir: string, profile: string): string | undefined {
  const candidates = [path.join(userDataDir, profile, "Network", "Cookies"), path.join(userDataDir, profile, "Cookies")];
  return candidates.find((f) => fs.existsSync(f));
}

export async function chromiumCookies(kind: ChromiumKind, userDataDir: string, profile: string, warnings: string[], all = false): Promise<Cookie[]> {
  const file = chromiumCookieFile(userDataDir, profile);
  if (!file) return [];
  let snap: ReturnType<typeof snapshot>;
  try {
    snap = snapshot(file);
  } catch {
    // Windows: the browser holds the file while it runs.
    warnings.push("cookies_locked");
    return [];
  }
  const keys = await keysFor(kind, userDataDir, warnings).catch(() => ({}) as Keys);
  try {
    const db = new DatabaseSync(snap.file, { readOnly: true });
    try {
      const meta = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value: string } | undefined;
      const hostPrefix = Number(meta?.value ?? 0) >= 24;
      const rows = db
        // Seconds in SQL: microseconds since 1601 do not fit a JavaScript number.
        .prepare(
          "SELECT host_key, name, value, encrypted_value, path, expires_utc / 1000000 AS expires_s, is_secure, is_httponly, samesite, is_persistent FROM cookies",
        )
        .all() as Record<string, unknown>[];
      const out: Cookie[] = [];
      let v20 = 0;
      let failed = 0;
      for (const r of rows) {
        // Chromium keeps a session cookie in its file while it runs and deletes it at the next
        // start unless it restores the last session. Camouwolf never does (the app opens it fresh),
        // so its session rows are dead; another browser of this machine may restore them.
        if (kind === "camouwolf" && !Number(r.is_persistent)) continue;
        let value = String(r.value ?? "");
        const enc = r.encrypted_value instanceof Uint8Array ? Buffer.from(r.encrypted_value) : null;
        if (!value && enc && enc.length) {
          const d = decrypt(enc, keys, hostPrefix);
          if (d === "v20") {
            v20++;
            continue;
          }
          if (d === null) {
            failed++;
            continue;
          }
          value = d;
        }
        const c: Cookie = {
          name: String(r.name ?? ""),
          value,
          domain: String(r.host_key ?? ""),
          path: String(r.path ?? "/") || "/",
          expires: Number(r.is_persistent) ? fromChromiumTime(r.expires_s) : -1,
          httpOnly: !!Number(r.is_httponly),
          secure: !!Number(r.is_secure),
          sameSite: sameSiteOf(Number(r.samesite)),
        };
        if (all || live(c)) out.push(c);
      }
      // Chrome 127+ on Windows binds its key to Chrome itself (app-bound): no one else can read it.
      if (v20) warnings.push("cookies_v20");
      if (failed) warnings.push(process.platform === "linux" ? "cookies_keyring" : "cookies_key");
      return out;
    } finally {
      db.close();
    }
  } finally {
    snap.done();
  }
}

function chromiumBookmarks(userDataDir: string, profile: string): bookmarks.Mark[] {
  try {
    return bookmarks.chromiumMarks(JSON.parse(fs.readFileSync(path.join(userDataDir, profile, "Bookmarks"), "utf8")));
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------ a profile's own data */

function within(root: string, value: unknown, name: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new RpcError(`${name} must be an absolute path`, "bad_request");
  const resolved = path.resolve(value);
  const rel = path.relative(root, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new RpcError(`${name} is outside the app's folders`, "bad_request");
  return resolved;
}

/** What a profile's data folder holds, read while the browser is closed (engine switch). */
export async function readProfile(p: { engine?: unknown; dir?: unknown }): Promise<Harvest> {
  const dir = within(DATA_DIR, p.dir, "dir");
  const warnings: string[] = [];
  if (!fs.existsSync(dir)) return { cookies: [], bookmarks: [], warnings };
  if (p.engine === "camouwolf") {
    return { cookies: await chromiumCookies("camouwolf", dir, "Default", warnings), bookmarks: chromiumBookmarks(dir, "Default"), warnings };
  }
  if (p.engine === "camoucat") {
    return { cookies: firefoxCookies(dir, warnings), bookmarks: bookmarks.read("camoucat", dir), warnings };
  }
  throw new RpcError("unknown engine", "bad_request");
}

/* ------------------------------------------------------------ browsers on this machine */

export interface Source {
  /** Stable key the app hands back: "<browser>|<user data dir>|<profile>". */
  key: string;
  browser: ChromiumKind | "firefox";
  family: "chromium" | "firefox";
  /** The browser's name for the profile ("Person 1", "default-release"). */
  name: string;
  dir: string;
  profile: string;
  cookies: boolean;
  bookmarks: boolean;
  /** Saved passwords (Login Data, logins.json or logins.db) are there. */
  logins: boolean;
}

function chromiumRoots(): [ChromiumKind, string][] {
  const home = os.homedir();
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    return [
      ["chrome", path.join(local, "Google", "Chrome", "User Data")],
      ["edge", path.join(local, "Microsoft", "Edge", "User Data")],
      ["brave", path.join(local, "BraveSoftware", "Brave-Browser", "User Data")],
      ["chromium", path.join(local, "Chromium", "User Data")],
    ];
  }
  if (process.platform === "darwin") {
    const sup = path.join(home, "Library", "Application Support");
    return [
      ["chrome", path.join(sup, "Google", "Chrome")],
      ["edge", path.join(sup, "Microsoft Edge")],
      ["brave", path.join(sup, "BraveSoftware", "Brave-Browser")],
      ["chromium", path.join(sup, "Chromium")],
    ];
  }
  const cfg = process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : path.join(home, ".config");
  return [
    ["chrome", path.join(cfg, "google-chrome")],
    ["edge", path.join(cfg, "microsoft-edge")],
    ["brave", path.join(cfg, "BraveSoftware", "Brave-Browser")],
    ["chromium", path.join(cfg, "chromium")],
    ["chromium", path.join(home, "snap", "chromium", "common", "chromium")],
  ];
}

function firefoxRoots(): string[] {
  const home = os.homedir();
  if (process.platform === "win32") return [path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "Mozilla", "Firefox")];
  if (process.platform === "darwin") return [path.join(home, "Library", "Application Support", "Firefox")];
  return [
    path.join(home, ".mozilla", "firefox"),
    path.join(home, "snap", "firefox", "common", ".mozilla", "firefox"),
    path.join(home, ".var", "app", "org.mozilla.firefox", ".mozilla", "firefox"),
  ];
}

function ini(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const m = /^\[(.+)\]$/.exec(line.trim());
    if (m) {
      section = m[1];
      out[section] = {};
    } else if (section && line.includes("=")) {
      const i = line.indexOf("=");
      out[section][line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return out;
}

/** Chromium and Firefox profiles found in their usual places. */
export function sources(): Source[] {
  const out: Source[] = [];
  for (const [browser, root] of chromiumRoots()) {
    if (!fs.existsSync(path.join(root, "Local State"))) continue;
    let names: Record<string, { name?: string }> = {};
    try {
      names = JSON.parse(fs.readFileSync(path.join(root, "Local State"), "utf8"))?.profile?.info_cache ?? {};
    } catch {
      /* fall back to the folder names */
    }
    const dirs = fs.readdirSync(root).filter((d) => d === "Default" || /^Profile \d+$/.test(d));
    for (const profile of dirs) {
      const dir = path.join(root, profile);
      const cookies = fs.existsSync(path.join(dir, "Network", "Cookies")) || fs.existsSync(path.join(dir, "Cookies"));
      const marks = fs.existsSync(path.join(dir, "Bookmarks"));
      const logins = fs.existsSync(path.join(dir, "Login Data"));
      if (!cookies && !marks && !logins) continue;
      out.push({ key: `${browser}|${root}|${profile}`, browser, family: "chromium", name: names[profile]?.name || profile, dir: root, profile, cookies, bookmarks: marks, logins });
    }
  }
  for (const root of firefoxRoots()) {
    let parsed: Record<string, Record<string, string>>;
    try {
      parsed = ini(fs.readFileSync(path.join(root, "profiles.ini"), "utf8"));
    } catch {
      continue;
    }
    for (const sec of Object.values(parsed)) {
      if (!sec.Path) continue;
      const dir = sec.IsRelative === "0" ? sec.Path : path.join(root, sec.Path);
      if (!fs.existsSync(dir)) continue;
      out.push({
        key: `firefox|${dir}|`,
        browser: "firefox",
        family: "firefox",
        name: sec.Name || path.basename(dir),
        dir,
        profile: "",
        cookies: fs.existsSync(path.join(dir, "cookies.sqlite")),
        bookmarks: fs.existsSync(path.join(dir, "places.sqlite")),
        logins: fs.existsSync(path.join(dir, "logins.json")) || fs.existsSync(path.join(dir, "logins.db")),
      });
    }
  }
  return out;
}

/** Reads one of sources(): only keys the listing gives are accepted. */
export async function readSource(p: { key?: unknown; cookies?: unknown; bookmarks?: unknown }): Promise<Harvest> {
  const src = sources().find((s) => s.key === p.key);
  if (!src) throw new RpcError("that browser profile was not found", "not_found");
  const warnings: string[] = [];
  const wantCookies = p.cookies !== false;
  const wantMarks = p.bookmarks !== false;
  if (src.family === "firefox") {
    let marks: bookmarks.Mark[] = [];
    if (wantMarks && src.bookmarks) {
      const snap = snapshot(path.join(src.dir, "places.sqlite"));
      try {
        marks = bookmarks.firefoxMarks(snap.file);
      } finally {
        snap.done();
      }
    }
    return { cookies: wantCookies ? firefoxCookies(src.dir, warnings) : [], bookmarks: marks, warnings };
  }
  return {
    cookies: wantCookies ? await chromiumCookies(src.browser as ChromiumKind, src.dir, src.profile, warnings) : [],
    bookmarks: wantMarks ? chromiumBookmarks(src.dir, src.profile) : [],
    warnings,
  };
}

/* ------------------------------------------------------------ cookie files */

/**
 * Cookies from text: JSON (Cookie-Editor, EditThisCookie, Playwright,
 * Puppeteer, antidetect exports) or Netscape cookies.txt.
 */
export function parseCookies(text: string): Cookie[] {
  const t = text.trim();
  if (!t) return [];
  if (t.startsWith("[") || t.startsWith("{")) {
    let data: unknown;
    try {
      data = JSON.parse(t);
    } catch {
      throw new RpcError("the cookies are not valid JSON", "bad_cookies");
    }
    const list = Array.isArray(data) ? data : Array.isArray((data as { cookies?: unknown }).cookies) ? (data as { cookies: unknown[] }).cookies : [data];
    return list.map(cookieFromJson).filter((c): c is Cookie => c !== null).filter(live);
  }
  const out: Cookie[] = [];
  for (const raw of t.split(/\r?\n/)) {
    let line = raw.trim();
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (!line || line.startsWith("#")) continue;
    const f = line.split("\t");
    if (f.length < 7) continue;
    const expires = Number(f[4]);
    out.push({
      domain: f[0],
      path: f[2] || "/",
      secure: f[3].toUpperCase() === "TRUE",
      expires: expires > 0 ? expires : -1,
      name: f[5],
      value: f.slice(6).join("\t"),
      httpOnly,
      sameSite: "Lax",
    });
  }
  if (!out.length) throw new RpcError("no cookies found (JSON or Netscape cookies.txt expected)", "bad_cookies");
  return out.filter(live);
}

function cookieFromJson(v: unknown): Cookie | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const name = typeof o.name === "string" ? o.name : null;
  let domain = typeof o.domain === "string" ? o.domain.trim() : typeof o.host === "string" ? o.host.trim() : null;
  if (name === null || !domain) return null;
  // Cookie-Editor and EditThisCookie mark a domain cookie by hostOnly, not always by the dot.
  if (o.hostOnly === false && !domain.startsWith(".")) domain = `.${domain}`;
  const raw = o.expirationDate ?? o.expires ?? o.expiry ?? o.expiration;
  let expires = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) / 1000 || Number(raw) : -1;
  if (expires > 1e11) expires = expires / 1000;
  if (o.session === true || !(expires > 0)) expires = -1;
  const ss = String(o.sameSite ?? "").toLowerCase();
  return {
    name,
    value: o.value === undefined || o.value === null ? "" : String(o.value),
    domain,
    path: typeof o.path === "string" && o.path ? o.path : "/",
    expires: expires === -1 ? -1 : Math.floor(expires),
    httpOnly: o.httpOnly === true,
    secure: o.secure === true,
    sameSite: ss === "strict" ? "Strict" : ss === "none" || ss === "no_restriction" ? "None" : "Lax",
  };
}

/** Cleans cookies handed in by the app (from any of the readers above). */
export function cookiesOf(v: unknown): Cookie[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, 100_000).map(cookieFromJson).filter((c): c is Cookie => c !== null).filter(live);
}

/* ------------------------------------------------------------ profile lists from other tools */

export interface ProxyRow {
  kind: "http" | "https" | "socks4" | "socks5";
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface ProfileRow {
  /** 1-based row in the file, for messages. */
  row: number;
  name: string;
  proxy: ProxyRow | null;
  cookies: Cookie[];
  notes: string;
  tags: string[];
  group: string;
  os: "windows" | "macos" | "linux" | "";
  /** "camoucat" for a Firefox user agent, else "camouwolf". */
  engine: "camouwolf" | "camoucat";
  startUrls: string[];
  /** What could not be read in this row ("proxy", "cookies"). */
  problems: string[];
}

/** What people paste as a proxy: URL, host:port:user:pass, user:pass@host:port. */
export function parseProxy(text: string, kindHint = ""): ProxyRow | null {
  const s = text.trim();
  if (!s) return null;
  const kindOf = (k: string): ProxyRow["kind"] => {
    const v = k.toLowerCase();
    return v.startsWith("socks4") ? "socks4" : v.startsWith("socks") ? "socks5" : v === "https" ? "https" : "http";
  };
  const url = /^(https?|socks4a?|socks5h?|socks):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^:/]+|\[[^\]]+\]):(\d+)\/?$/i.exec(s);
  if (url) {
    return {
      kind: kindOf(url[1]),
      username: decodeURIComponent(url[2] ?? ""),
      password: decodeURIComponent(url[3] ?? ""),
      host: url[4].replace(/^\[|\]$/g, ""),
      port: Number(url[5]),
    };
  }
  const kind = kindOf(kindHint || "http");
  const at = /^([^:@]+):([^@]*)@([^:]+):(\d+)$/.exec(s);
  if (at) return { kind, username: at[1], password: at[2], host: at[3], port: Number(at[4]) };
  const parts = s.split(":");
  if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
    return { kind, host: parts[0], port: Number(parts[1]), username: parts[2] ?? "", password: parts.slice(3).join(":") };
  }
  return null;
}

/** Column names other tools use, folded (lower case, no spaces, dashes or underscores). */
const COLUMNS: Record<string, string[]> = {
  name: ["name", "profilename", "profile", "title", "accountname", "ten", "tên"],
  proxy: ["proxy", "proxyurl", "proxystring"],
  proxyType: ["proxytype", "proxyprotocol", "protocol", "proxymode"],
  proxyHost: ["proxyhost", "host", "proxyip", "ip", "proxyaddress"],
  proxyPort: ["proxyport", "port"],
  proxyUser: ["proxyuser", "proxyusername", "proxylogin", "username", "login", "user"],
  proxyPass: ["proxypassword", "proxypass", "password", "pass"],
  cookies: ["cookies", "cookie", "cookiejson"],
  notes: ["notes", "note", "remark", "remarks", "description", "comment", "comments", "ghichu", "ghichú"],
  tags: ["tags", "tag", "labels", "label"],
  group: ["group", "groupname", "folder", "category", "nhom", "nhóm"],
  ua: ["ua", "useragent"],
  os: ["os", "platform", "system"],
  urls: ["urls", "starturls", "openurls", "tabs", "url", "website", "websites"],
};

function fold(k: string): string {
  return k.toLowerCase().replace(/[\s_\-.]/g, "");
}

/** RFC 4180-ish: quotes, doubled quotes, newlines inside quotes. */
function splitDelimited(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === sep) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ""));
}

function records(text: string): Record<string, unknown>[] {
  const t = text.replace(/^\uFEFF/, "").trim();
  if (t.startsWith("[") || t.startsWith("{")) {
    let data: unknown;
    try {
      data = JSON.parse(t);
    } catch {
      throw new RpcError("the file is not valid JSON", "bad_file");
    }
    const o = data as Record<string, unknown>;
    const list = Array.isArray(data) ? data : Array.isArray(o.profiles) ? o.profiles : Array.isArray(o.data) ? o.data : Array.isArray(o.list) ? o.list : [data];
    return list.filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
  }
  const first = t.split(/\r?\n/, 1)[0];
  const sep = ["\t", ";", ",", "|"].map((c) => [c, first.split(c).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows = splitDelimited(t, sep);
  if (rows.length < 2) throw new RpcError("the file needs a header row and at least one profile", "bad_file");
  const header = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

function pick(rec: Record<string, unknown>, field: keyof typeof COLUMNS): unknown {
  const names = COLUMNS[field];
  for (const [k, v] of Object.entries(rec)) {
    if (names.includes(fold(k)) && v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

function text(v: unknown): string {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
}

function list(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(text).filter(Boolean);
  return text(v)
    .split(/[\n,;|]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function osOf(osText: string, ua: string): ProfileRow["os"] {
  const s = `${osText} ${ua}`.toLowerCase();
  if (/windows|win32|win64|\bwin\b/.test(s)) return "windows";
  if (/mac ?os|macintosh|darwin|\bmac\b|osx/.test(s)) return "macos";
  if (/android|iphone|ipad/.test(s)) return "";
  if (/linux|x11|ubuntu/.test(s)) return "linux";
  return "";
}

/** Profiles listed in a file another tool exported (CSV, TSV, TXT or JSON). */
export function parseProfiles(p: { path?: unknown }): { rows: ProfileRow[]; total: number } {
  if (typeof p.path !== "string" || !path.isAbsolute(p.path)) throw new RpcError("pick a file", "bad_request");
  const stat = fs.statSync(p.path);
  if (stat.size > 50 * 1024 * 1024) throw new RpcError("the file is larger than 50 MB", "bad_file");
  const recs = records(fs.readFileSync(p.path, "utf8"));
  const rows: ProfileRow[] = recs.slice(0, 5000).map((rec, i) => {
    const problems: string[] = [];
    // Some tools nest it: {proxy: {type, host, port, username, password}}.
    const nested = pick(rec, "proxy");
    if (nested && typeof nested === "object" && !Array.isArray(nested)) Object.assign(rec, Object.fromEntries(Object.entries(nested).map(([k, v]) => [`proxy_${k}`, v])));
    const proxyText = typeof nested === "object" ? "" : text(nested);
    const type = text(pick(rec, "proxyType"));
    let proxy: ProxyRow | null = null;
    if (proxyText && !/^(none|no|direct|-|không)$/i.test(proxyText)) {
      proxy = parseProxy(proxyText, type);
      if (!proxy) problems.push("proxy");
    } else if (text(pick(rec, "proxyHost")) && text(pick(rec, "proxyPort"))) {
      const port = Number(text(pick(rec, "proxyPort")));
      if (port > 0 && port < 65536) {
        proxy = {
          kind: (parseProxy(`x:1`, type) as ProxyRow).kind,
          host: text(pick(rec, "proxyHost")),
          port,
          username: text(pick(rec, "proxyUser")),
          password: text(pick(rec, "proxyPass")),
        };
      } else problems.push("proxy");
    }
    let cookies: Cookie[] = [];
    const rawCookies = pick(rec, "cookies");
    if (rawCookies !== undefined) {
      try {
        cookies = typeof rawCookies === "string" ? parseCookies(rawCookies) : cookiesOf(rawCookies);
      } catch {
        problems.push("cookies");
      }
    }
    const ua = text(pick(rec, "ua"));
    const urls = list(pick(rec, "urls")).filter((u) => /^https?:\/\//i.test(u) || /^[\w-]+(\.[\w-]+)+(\/|$)/.test(u));
    return {
      row: i + 2,
      name: text(pick(rec, "name")).slice(0, 200),
      proxy,
      cookies,
      notes: text(pick(rec, "notes")).slice(0, 20_000),
      tags: list(pick(rec, "tags")).slice(0, 20),
      group: text(pick(rec, "group")).slice(0, 100),
      os: osOf(text(pick(rec, "os")), ua),
      engine: /firefox\//i.test(ua) && !/seamonkey/i.test(ua) ? "camoucat" : "camouwolf",
      startUrls: urls.slice(0, 20),
      problems,
    };
  });
  return { rows, total: recs.length };
}
