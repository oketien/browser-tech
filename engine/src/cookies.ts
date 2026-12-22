/**
 * The cookie manager: a profile's cookies, read and changed in the running
 * browser when it is open, or in its data folder when it is closed.
 *
 * A closed profile's cookies are written straight into the browser's own
 * database (Firefox: cookies.sqlite; Chromium: Cookies, values encrypted
 * the way Camouwolf encrypts them). Session cookies are not kept there by
 * the browsers, so they wait in the import file the next launch adds.
 */
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR } from "./config.js";
import { RpcError } from "./errors.js";
import * as launch from "./launch.js";
import * as transfer from "./transfer.js";

export type Cookie = transfer.Cookie;
export interface Listed extends Cookie {
  /** Waits in the import file for the next launch (a closed profile's session cookie). */
  queued?: boolean;
}
export interface CookieKey {
  name: string;
  domain: string;
  path: string;
}

/** The file the next launch adds cookies and bookmarks from (the app's IMPORT_FILE). */
export const IMPORT_FILE = "camou-import.json";
const MAX = 100_000;

type Engine = "camouwolf" | "camoucat";

function engineOf(v: unknown): Engine {
  if (v === "camouwolf" || v === "camoucat") return v;
  throw new RpcError("unknown engine", "bad_request");
}

function dirOf(v: unknown): string {
  if (typeof v !== "string" || !path.isAbsolute(v)) throw new RpcError("dir must be an absolute path", "bad_request");
  const resolved = path.resolve(v);
  const rel = path.relative(DATA_DIR, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new RpcError("dir is outside the app's folders", "bad_request");
  return resolved;
}

const keyOf = (c: CookieKey) => `${c.domain.toLowerCase()}\n${c.path}\n${c.name}`;

function keysOf(v: unknown): CookieKey[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((k): k is Record<string, unknown> => !!k && typeof k === "object")
    .map((k) => ({ name: String(k.name ?? ""), domain: String(k.domain ?? ""), path: String(k.path ?? "/") || "/" }))
    .filter((k) => k.domain);
}

/** Cookies from the app, checked: whatever a browser would refuse outright is refused here. */
export function cleanCookies(v: unknown): Cookie[] {
  if (!Array.isArray(v)) return [];
  if (v.length > MAX) throw new RpcError(`at most ${MAX} cookies at once`, "bad_request");
  const out: Cookie[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    const name = String(o.name ?? "");
    const domain = String(o.domain ?? "").trim().toLowerCase();
    const value = String(o.value ?? "");
    if (!domain || /[\s;,]/.test(domain) || /[;\r\n\t=]/.test(name) || /[;\r\n]/.test(value)) {
      throw new RpcError(`cookie “${name}” for “${domain}” is not valid`, "bad_cookie");
    }
    if (name.length + value.length > 4096) throw new RpcError(`cookie “${name}” is longer than 4096 bytes`, "bad_cookie");
    const p = String(o.path ?? "/") || "/";
    // An IP address has no subdomains: a domain cookie for one is a host cookie.
    const bare = domain.replace(/^\./, "");
    const host = /^[\d.]+$|:/.test(bare) ? bare : domain;
    const expires = typeof o.expires === "number" && o.expires > 0 ? Math.floor(o.expires) : -1;
    const secure = o.secure === true;
    // Browsers refuse SameSite=None without Secure. Making the cookie Secure would hide it from
    // the http site that set it, so it keeps its Secure flag and gets the browsers' default, Lax.
    const ss = o.sameSite === "Strict" || (o.sameSite === "None" && secure) ? o.sameSite : "Lax";
    out.push({ name, value, domain: host, path: p.startsWith("/") ? p : `/${p}`, expires, httpOnly: o.httpOnly === true, secure, sameSite: ss });
  }
  return out;
}

/* ------------------------------------------------------------ the import queue */

function readQueue(dir: string): Record<string, unknown> {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, IMPORT_FILE), "utf8"));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function writeQueue(dir: string, q: Record<string, unknown>) {
  const file = path.join(dir, IMPORT_FILE);
  const empty = !(Array.isArray(q.cookies) && q.cookies.length) && !(Array.isArray(q.bookmarks) && q.bookmarks.length);
  if (empty) {
    fs.rmSync(file, { force: true });
    return;
  }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(q), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/* ------------------------------------------------------------ list */

export interface ListParams {
  id?: unknown;
  engine?: unknown;
  dir?: unknown;
  /** Include cookies past their expiry (closed profiles only: a running browser drops them). */
  expired?: unknown;
}

type Live = NonNullable<ReturnType<typeof launch.liveSession>>;

/**
 * A running browser's cookies, with SameSite as its cookie file has it.
 * Camoucat (Juggler) reports a cookie set without SameSite as "None", the same
 * as one set with SameSite=None; Firefox's file tells them apart (and the
 * closed profile's list reads it). `unset`: the keys of the cookies Firefox
 * holds without SameSite, listed as Lax.
 */
async function liveCookies(s: Live): Promise<{ cookies: Cookie[]; unset: Set<string> }> {
  const unset = new Set<string>();
  const raw = await s.context.cookies();
  let disk: Map<string, Cookie> | null = null;
  // Only a Secure one can really be SameSite=None: look those up in the file (where a cookie
  // set a moment ago or a session cookie is not; it stays None).
  if (s.engine === "camoucat" && raw.some((c) => c.sameSite === "None" && c.secure)) {
    disk = new Map(transfer.firefoxCookies(s.userDataDir, [], true).map((c) => [keyOf(c), c]));
  }
  const cookies = raw.map((c) => {
    const cookie: Cookie = {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires > 0 ? Math.floor(c.expires) : -1,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    };
    if (s.engine === "camoucat" && c.sameSite === "None") {
      const filed = c.secure ? disk?.get(keyOf(cookie))?.sameSite : "Lax";
      if (filed === "Lax") {
        cookie.sameSite = "Lax";
        unset.add(keyOf(cookie));
      }
    }
    return cookie;
  });
  return { cookies, unset };
}

export async function list(p: ListParams): Promise<{ cookies: Listed[]; live: boolean; warnings: string[] }> {
  const s = launch.liveSession(p.id);
  if (s) return { cookies: (await liveCookies(s)).cookies, live: true, warnings: [] };
  if (launch.inUse(p.id)) throw new RpcError("the profile is starting or closing", "busy");
  const engine = engineOf(p.engine);
  const dir = dirOf(p.dir);
  const warnings: string[] = [];
  const all = p.expired === true;
  const disk = !fs.existsSync(dir)
    ? []
    : engine === "camoucat"
      ? transfer.firefoxCookies(dir, warnings, all)
      : await transfer.chromiumCookies("camouwolf", dir, "Default", warnings, all);
  const byKey = new Map<string, Listed>(disk.map((c) => [keyOf(c), c]));
  for (const c of transfer.cookiesOf(readQueue(dir).cookies)) byKey.set(keyOf(c), { ...c, queued: true });
  return { cookies: [...byKey.values()], live: false, warnings };
}

/* ------------------------------------------------------------ write */

export interface WriteParams extends ListParams {
  /** Added, or replacing the cookie with the same name, domain and path. */
  set?: unknown;
  /** Removed first. */
  remove?: unknown;
  /** "all": every cookie; "expired": those past their expiry; or a list of domains (subdomains too). */
  clear?: unknown;
}

export interface WriteResult {
  set: number;
  removed: number;
  /** Refused by the browser (running) or by this writer. */
  failed: number;
  /** Session cookies of a closed profile, added at its next launch. */
  queued: number;
  live: boolean;
}

function domainMatch(cookieDomain: string, domains: string[]): boolean {
  const d = cookieDomain.replace(/^\./, "").toLowerCase();
  return domains.some((x) => d === x || d.endsWith(`.${x}`));
}

function clearOf(v: unknown): "all" | "expired" | string[] | null {
  if (v === "all" || v === "expired") return v;
  if (Array.isArray(v)) {
    const list = v.map((x) => String(x).trim().replace(/^\./, "").toLowerCase()).filter(Boolean);
    return list.length ? list : null;
  }
  return null;
}

export async function write(p: WriteParams): Promise<WriteResult> {
  const set = cleanCookies(p.set);
  const remove = keysOf(p.remove);
  const clear = clearOf(p.clear);
  const s = launch.liveSession(p.id);
  if (s) return writeLive(s, set, remove, clear);
  if (launch.inUse(p.id)) throw new RpcError("the profile is starting or closing", "busy");
  const engine = engineOf(p.engine);
  const dir = dirOf(p.dir);
  fs.mkdirSync(dir, { recursive: true });
  return writeDisk(engine, dir, set, remove, clear);
}

async function writeLive(
  s: Live,
  set: Cookie[],
  remove: CookieKey[],
  clear: ReturnType<typeof clearOf>,
): Promise<WriteResult> {
  if (s.engine === "camoucat" && set.some((c) => c.sameSite === "Lax")) {
    // A cookie Firefox holds without SameSite is listed as Lax: given back as Lax (its value
    // edited, say), it stays without SameSite. Juggler stores "None" as Firefox's "not set".
    const { unset } = await liveCookies(s);
    set = set.map((c) => (c.sameSite === "Lax" && unset.has(keyOf(c)) ? { ...c, sameSite: "None" } : c));
  }
  let removed = 0;
  if (clear === "all") {
    removed += (await s.context.cookies()).length;
    await s.context.clearCookies();
  } else if (Array.isArray(clear)) {
    for (const c of await s.context.cookies()) {
      if (!domainMatch(c.domain, clear)) continue;
      await s.context.clearCookies({ name: c.name, domain: c.domain, path: c.path });
      removed++;
    }
  }
  // A running browser has already dropped expired cookies.
  for (const k of remove) {
    await s.context.clearCookies({ name: k.name, domain: k.domain, path: k.path });
    removed++;
  }
  const added = set.length ? await launch.addCookies(s.context, s.engine, set) : { cookies: 0, cookiesFailed: 0 };
  return { set: added.cookies, removed, failed: added.cookiesFailed, queued: 0, live: true };
}

async function writeDisk(engine: Engine, dir: string, set: Cookie[], remove: CookieKey[], clear: ReturnType<typeof clearOf>): Promise<WriteResult> {
  const now = Date.now() / 1000;
  // Session cookies wait for the next launch; so does everything when the browser has no database yet.
  const store = engine === "camoucat" ? firefoxStore(dir) : await chromiumStore(dir);
  // Written as the browser would keep them: at most 400 days ahead.
  const persistent = store ? set.filter((c) => c.expires > 0).map((c) => transfer.capped(c, now)) : [];
  const waiting = store ? set.filter((c) => c.expires <= 0) : set;

  let written = 0;
  let removed = 0;
  if (store) {
    try {
      const r = store.apply(persistent, remove, clear, now);
      removed += r.removed;
      written = r.written;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new RpcError(/locked|busy/i.test(msg) ? "the browser's cookie file is in use" : `could not write the cookies: ${msg}`, "cookies_write");
    } finally {
      store.close();
    }
  }

  const q = readQueue(dir);
  let queuedList = transfer.cookiesOf(q.cookies);
  const before = queuedList.length;
  const drop = new Set([...remove, ...set].map(keyOf));
  queuedList = queuedList.filter((c) => {
    if (drop.has(keyOf(c))) return false;
    if (clear === "all") return false;
    if (clear === "expired") return c.expires === -1 || c.expires > now;
    if (Array.isArray(clear)) return !domainMatch(c.domain, clear);
    return true;
  });
  removed += before - queuedList.length;
  queuedList.push(...waiting);
  q.cookies = queuedList;
  writeQueue(dir, q);
  return { set: written + waiting.length, removed, failed: persistent.length - written, queued: waiting.length, live: false };
}

interface Store {
  apply(set: Cookie[], remove: CookieKey[], clear: ReturnType<typeof clearOf>, now: number): { written: number; removed: number };
  close(): void;
}

function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((r) => r.name));
}

function insert(db: DatabaseSync, table: string, cols: Set<string>, row: Record<string, unknown>) {
  const names = Object.keys(row).filter((k) => cols.has(k));
  const sql = `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
  db.prepare(sql).run(...(names.map((n) => row[n]) as (string | number | bigint | Uint8Array | null)[]));
}

/** Runs `body` in one transaction: all of it or none. */
function atomically<T>(db: DatabaseSync, body: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = body();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/* ------------------------------------------------------------ Firefox */

const FF_SAMESITE = { None: 0, Lax: 1, Strict: 2 } as const;

function firefoxStore(dir: string): Store | null {
  const file = path.join(dir, "cookies.sqlite");
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 3000");
  const cols = columns(db, "moz_cookies");
  // Firefox 136+ (schema 16) keeps the expiry in milliseconds; earlier ones in seconds.
  const sample = db.prepare("SELECT expiry FROM moz_cookies WHERE expiry > 0 LIMIT 1").get() as { expiry: number } | undefined;
  const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  const millis = sample ? Number(sample.expiry) > 1e11 : version >= 16;
  const unit = millis ? 1000 : 1;
  return {
    apply(set, remove, clear, now) {
      return atomically(db, () => {
        let removed = 0;
        const del = db.prepare("DELETE FROM moz_cookies WHERE host = ? AND name = ? AND path = ? AND originAttributes = ''");
        if (clear === "all") removed += Number(db.prepare("DELETE FROM moz_cookies WHERE originAttributes = ''").run().changes);
        else if (clear === "expired") removed += Number(db.prepare("DELETE FROM moz_cookies WHERE expiry > 0 AND expiry < ?").run(Math.floor(now * unit)).changes);
        else if (Array.isArray(clear)) {
          for (const d of clear) {
            removed += Number(
              db.prepare("DELETE FROM moz_cookies WHERE originAttributes = '' AND (ltrim(host, '.') = ? OR host LIKE ?)").run(d, `%.${d}`).changes,
            );
          }
        }
        for (const k of remove) removed += Number(del.run(k.domain, k.name, k.path).changes);
        const micros = BigInt(Date.now()) * 1000n;
        let written = 0;
        set.forEach((c, i) => {
          del.run(c.domain, c.name, c.path);
          insert(db, "moz_cookies", cols, {
            originAttributes: "",
            name: c.name,
            value: c.value,
            host: c.domain,
            path: c.path,
            expiry: c.expires * unit,
            lastAccessed: micros,
            creationTime: micros + BigInt(i),
            updateTime: micros,
            isSecure: c.secure ? 1 : 0,
            isHttpOnly: c.httpOnly ? 1 : 0,
            inBrowserElement: 0,
            sameSite: FF_SAMESITE[c.sameSite],
            rawSameSite: FF_SAMESITE[c.sameSite],
            // Which schemes may read it: https only for a Secure cookie, both otherwise.
            schemeMap: c.secure ? 2 : 3,
            isPartitionedAttributeSet: 0,
          });
          written++;
        });
        return { written, removed };
      });
    },
    close: () => db.close(),
  };
}

/* ------------------------------------------------------------ Chromium */

const CR_SAMESITE = { None: 0, Lax: 1, Strict: 2 } as const;
/** Seconds between 1601 (Chromium's epoch) and 1970. */
const EPOCH_DELTA = 11644473600n;

function chromiumTime(seconds: number): bigint {
  return (BigInt(Math.floor(seconds)) + EPOCH_DELTA) * 1_000_000n;
}

function encrypt(value: string, host: string, keys: transfer.Keys, hostPrefix: boolean): Buffer | null {
  let plain = Buffer.from(value, "utf8");
  if (hostPrefix) plain = Buffer.concat([createHash("sha256").update(host).digest(), plain]);
  if (keys.gcm) {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", keys.gcm, nonce);
    const body = Buffer.concat([c.update(plain), c.final()]);
    return Buffer.concat([Buffer.from("v10"), nonce, body, c.getAuthTag()]);
  }
  if (keys.v10) {
    const c = createCipheriv("aes-128-cbc", keys.v10, Buffer.alloc(16, 0x20));
    return Buffer.concat([Buffer.from("v10"), c.update(plain), c.final()]);
  }
  return null;
}

async function chromiumStore(dir: string): Promise<Store | null> {
  const file = transfer.chromiumCookieFile(dir, "Default");
  if (!file) return null;
  // Camouwolf's own key: fixed on Linux and macOS, the user's DPAPI on Windows.
  const k = await transfer.keysFor("camouwolf", dir, []);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 3000");
  const cols = columns(db, "cookies");
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value: string } | undefined;
  const hostPrefix = Number(meta?.value ?? 0) >= 24;
  // Chromium writes 1 here for an unpartitioned cookie and looks for that value when it deletes one:
  // a row with another value would outlive its deletion.
  const ancestor = cols.has("has_cross_site_ancestor")
    ? Number((db.prepare("SELECT has_cross_site_ancestor AS a FROM cookies WHERE top_frame_site_key = '' LIMIT 1").get() as { a?: number } | undefined)?.a ?? 1)
    : 0;
  return {
    apply(set, remove, clear, now) {
      return atomically(db, () => {
        let removed = 0;
        const del = db.prepare("DELETE FROM cookies WHERE host_key = ? AND name = ? AND path = ? AND top_frame_site_key = ''");
        if (clear === "all") removed += Number(db.prepare("DELETE FROM cookies").run().changes);
        else if (clear === "expired") removed += Number(db.prepare("DELETE FROM cookies WHERE has_expires = 1 AND expires_utc < ?").run(chromiumTime(now)).changes);
        else if (Array.isArray(clear)) {
          for (const d of clear) {
            removed += Number(db.prepare("DELETE FROM cookies WHERE ltrim(host_key, '.') = ? OR host_key LIKE ?").run(d, `%.${d}`).changes);
          }
        }
        for (const r of remove) removed += Number(del.run(r.domain, r.name, r.path).changes);
        const nowUtc = chromiumTime(Date.now() / 1000) + BigInt(Date.now() % 1000) * 1000n;
        let written = 0;
        set.forEach((c, i) => {
          del.run(c.domain, c.name, c.path);
          const enc = encrypt(c.value, c.domain, k, hostPrefix);
          insert(db, "cookies", cols, {
            creation_utc: nowUtc + BigInt(i),
            host_key: c.domain,
            top_frame_site_key: "",
            name: c.name,
            // No key (Windows without DPAPI): Chromium still reads a plain value.
            value: enc ? "" : c.value,
            encrypted_value: enc ?? Buffer.alloc(0),
            path: c.path,
            expires_utc: chromiumTime(c.expires),
            is_secure: c.secure ? 1 : 0,
            is_httponly: c.httpOnly ? 1 : 0,
            last_access_utc: nowUtc,
            has_expires: 1,
            is_persistent: 1,
            priority: 1,
            samesite: CR_SAMESITE[c.sameSite],
            source_scheme: c.secure ? 2 : 1,
            source_port: c.secure ? 443 : 80,
            last_update_utc: nowUtc,
            source_type: 0,
            has_cross_site_ancestor: ancestor,
          });
          written++;
        });
        return { written, removed };
      });
    },
    close: () => db.close(),
  };
}

/* ------------------------------------------------------------ export */

/** Cookies as text: "json" (Cookie-Editor's format, which most tools read) or "netscape" (cookies.txt). */
export function format(p: { cookies?: unknown; format?: unknown }): { text: string } {
  const list = cleanCookies(p.cookies);
  if (p.format === "netscape") {
    const lines = ["# Netscape HTTP Cookie File", ""];
    for (const c of list) {
      const domain = c.httpOnly ? `#HttpOnly_${c.domain}` : c.domain;
      const sub = c.domain.startsWith(".") ? "TRUE" : "FALSE";
      lines.push([domain, sub, c.path, c.secure ? "TRUE" : "FALSE", String(c.expires > 0 ? c.expires : 0), c.name, c.value].join("\t"));
    }
    return { text: `${lines.join("\n")}\n` };
  }
  const json = list.map((c) => ({
    domain: c.domain,
    ...(c.expires > 0 ? { expirationDate: c.expires } : {}),
    hostOnly: !c.domain.startsWith("."),
    httpOnly: c.httpOnly,
    name: c.name,
    path: c.path,
    sameSite: c.sameSite === "None" ? "no_restriction" : c.sameSite.toLowerCase(),
    secure: c.secure,
    session: c.expires <= 0,
    storeId: null,
    value: c.value,
  }));
  return { text: JSON.stringify(json, null, 2) };
}

/* ------------------------------------------------------------ check */

/** Sites whose sign-in lives in known cookies: all of `all`, or any of `any`. */
export const SITES: { id: string; name: string; domains: string[]; all?: string[]; any?: string[] }[] = [
  { id: "google", name: "Google", domains: ["google.com"], any: ["__Secure-1PSID", "SID"] },
  { id: "facebook", name: "Facebook", domains: ["facebook.com"], all: ["c_user", "xs"] },
  { id: "instagram", name: "Instagram", domains: ["instagram.com"], all: ["sessionid"] },
  { id: "tiktok", name: "TikTok", domains: ["tiktok.com"], any: ["sessionid", "sessionid_ss"] },
  { id: "x", name: "X (Twitter)", domains: ["x.com", "twitter.com"], all: ["auth_token"] },
  { id: "linkedin", name: "LinkedIn", domains: ["linkedin.com"], all: ["li_at"] },
  { id: "amazon", name: "Amazon", domains: ["amazon.com"], all: ["at-main"] },
  { id: "github", name: "GitHub", domains: ["github.com"], all: ["user_session"] },
  { id: "reddit", name: "Reddit", domains: ["reddit.com"], all: ["reddit_session"] },
  { id: "microsoft", name: "Microsoft", domains: ["login.live.com", "login.microsoftonline.com"], any: ["ESTSAUTHPERSISTENT", "__Host-MSAAUTH"] },
  { id: "shopee", name: "Shopee", domains: ["shopee.vn", "shopee.co.id", "shopee.co.th", "shopee.ph", "shopee.sg", "shopee.com.my", "shopee.tw", "shopee.com.br"], all: ["SPC_EC"] },
];

export interface SiteState {
  id: string;
  /** "in": signed in; "expired": the sign-in cookies are there but past their expiry. */
  state: "in" | "expired";
  /** When the sign-in ends (the earliest of its cookies), seconds; -1: at the end of the session. */
  expires: number;
}

export interface Summary {
  total: number;
  expired: number;
  /** Ending within `soonDays`. */
  soon: number;
  session: number;
  domains: number;
  sites: SiteState[];
}

export function summarize(cookies: Cookie[], soonDays = 7, now = Date.now() / 1000): Summary {
  const isExpired = (c: Cookie) => c.expires > 0 && c.expires <= now;
  const sites: SiteState[] = [];
  for (const site of SITES) {
    const mine = cookies.filter((c) => domainMatch(c.domain, site.domains));
    const names = site.all ?? site.any ?? [];
    const found = names.map((n) => mine.filter((c) => c.name === n));
    const ok = site.all ? found.every((f) => f.length) : found.some((f) => f.length);
    if (!ok) continue;
    const used = found.flat();
    const liveOnes = used.filter((c) => !isExpired(c));
    const liveOk = site.all ? found.every((f) => f.some((c) => !isExpired(c))) : liveOnes.length > 0;
    const ends = (liveOk ? liveOnes : used).map((c) => c.expires);
    const expires = ends.some((e) => e > 0) ? Math.min(...ends.filter((e) => e > 0)) : -1;
    sites.push({ id: site.id, state: liveOk ? "in" : "expired", expires });
  }
  return {
    total: cookies.length,
    expired: cookies.filter(isExpired).length,
    soon: cookies.filter((c) => c.expires > now && c.expires <= now + soonDays * 86400).length,
    session: cookies.filter((c) => c.expires <= 0).length,
    domains: new Set(cookies.map((c) => c.domain.replace(/^\./, ""))).size,
    sites,
  };
}

export async function check(p: ListParams & { soonDays?: unknown }): Promise<Summary & { live: boolean; warnings: string[] }> {
  const r = await list({ ...p, expired: true });
  const soon = typeof p.soonDays === "number" && p.soonDays > 0 ? p.soonDays : 7;
  return { ...summarize(r.cookies, soon), live: r.live, warnings: r.warnings };
}

export function sites() {
  return SITES.map(({ id, name, domains }) => ({ id, name, domains }));
}
