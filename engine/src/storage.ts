/**
 * What sites keep in a profile besides cookies: localStorage and IndexedDB.
 *
 * Closed profile: read from the data folder (localStorage values, the
 * IndexedDB databases' names), never written. Running profile: read and
 * changed through the browser, in a tab that opens the site's origin without
 * loading it (the request is answered here with an empty page), so scripts
 * see the same storage the site does.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BrowserContext, Page } from "playwright-core";
import { DATA_DIR } from "./config.js";
import { RpcError } from "./errors.js";
import * as launch from "./launch.js";
import * as leveldb from "./leveldb.js";
import { uncompress } from "./snappy.js";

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

/** "https://example.com" or "http://host:port": the only origins handled. */
export function originOf(v: unknown): string {
  try {
    const u = new URL(String(v));
    if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname) return u.origin;
  } catch {
    /* refused below */
  }
  throw new RpcError("origin must be an http(s) origin", "bad_request");
}

export interface OriginInfo {
  origin: string;
  /** Number of localStorage keys, when known. */
  local: number | null;
  /** IndexedDB database names (null: there are some, names unknown while closed). */
  idb: string[] | null;
  bytes: number;
}

function dirSize(p: string): number {
  let total = 0;
  try {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const f = path.join(p, e.name);
      if (e.isDirectory()) total += dirSize(f);
      else if (e.isFile()) total += fs.statSync(f).size;
    }
  } catch {
    /* gone meanwhile */
  }
  return total;
}

/* ------------------------------------------------------------ Firefox on disk */

/** "https+++example.com+8443" → "https://example.com:8443"; null for extensions, containers, files. */
export function firefoxOrigin(folder: string): string | null {
  if (folder.includes("^")) return null; // containers, private browsing, partitions
  const m = /^(https?)\+\+\+(.+?)(?:\+(\d+))?$/.exec(folder);
  if (!m) return null;
  let host = m[2];
  // IPv6 hosts are written with + for each :.
  if (host.startsWith("[")) host = host.replace(/\+/g, ":");
  return `${m[1]}://${host}${m[3] ? `:${m[3]}` : ""}`;
}

function sqlite(file: string): DatabaseSync | null {
  if (!fs.existsSync(file)) return null;
  try {
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return null;
  }
}

function firefoxLocal(originDir: string): { key: string; value: string }[] | null {
  const db = sqlite(path.join(originDir, "ls", "data.sqlite"));
  if (!db) return null;
  try {
    const rows = db.prepare("SELECT key, conversion_type, compression_type, value FROM data").all() as Record<string, unknown>[];
    return rows.map((r) => {
      let v: Buffer = Buffer.from(r.value as Uint8Array);
      if (Number(r.compression_type) === 1) v = uncompress(v);
      return { key: String(r.key), value: Number(r.conversion_type) === 1 ? v.toString("utf8") : v.toString("utf16le") };
    });
  } finally {
    db.close();
  }
}

function firefoxIdb(originDir: string): string[] {
  const dir = path.join(originDir, "idb");
  const names: string[] = [];
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".sqlite"));
  } catch {
    return names;
  }
  for (const f of files) {
    const db = sqlite(path.join(dir, f));
    if (!db) continue;
    try {
      const row = db.prepare("SELECT name, version FROM database").get() as { name?: string; version?: number } | undefined;
      // Version 0 is an empty leftover of an aborted open, not a database the site made.
      if (row?.name !== undefined && Number(row.version) > 0) names.push(String(row.name));
    } catch {
      /* not an IndexedDB file */
    } finally {
      db.close();
    }
  }
  return names.sort();
}

function firefoxOrigins(dir: string): OriginInfo[] {
  const root = path.join(dir, "storage", "default");
  let folders: string[] = [];
  try {
    folders = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out: OriginInfo[] = [];
  for (const folder of folders) {
    const origin = firefoxOrigin(folder);
    if (!origin) continue;
    const p = path.join(root, folder);
    let local: number | null = null;
    try {
      local = firefoxLocal(p)?.length ?? null;
    } catch {
      /* unreadable */
    }
    const idb = firefoxIdb(p);
    out.push({ origin, local, idb, bytes: dirSize(p) });
  }
  return out;
}

/* ------------------------------------------------------------ Chromium on disk */

/** Chromium's localStorage keys: "_<origin>\0<key>" and "META:<origin>"; strings are 0x00+UTF-16LE or 0x01+Latin-1. */
function chromiumString(b: Buffer): string {
  if (!b.length) return "";
  return b[0] === 0 ? b.subarray(1).toString("utf16le") : b.subarray(1).toString("latin1");
}

/** Storage keys may carry a partition ("^0https://top.site"): only first-party origins are listed. */
function plainOrigin(key: string): string | null {
  if (key.includes("^")) return null;
  try {
    const u = new URL(key);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin === key.replace(/\/$/, "") ? u.origin : null;
  } catch {
    return null;
  }
}

function chromiumLocalAll(dir: string): Map<string, { key: string; value: string }[]> {
  const db = leveldb.readAll(path.join(dir, "Default", "Local Storage", "leveldb"));
  const out = new Map<string, { key: string; value: string }[]>();
  for (const [k, v] of db) {
    if (k.startsWith("META:")) {
      const origin = plainOrigin(k.slice(5));
      if (origin && !out.has(origin)) out.set(origin, []);
      continue;
    }
    if (!k.startsWith("_")) continue;
    const zero = k.indexOf("\0");
    if (zero < 0) continue;
    const origin = plainOrigin(k.slice(1, zero));
    if (!origin) continue;
    const list = out.get(origin) ?? [];
    list.push({ key: chromiumString(Buffer.from(k.slice(zero + 1), "latin1")), value: chromiumString(v) });
    out.set(origin, list);
  }
  return out;
}

/** "https_example.com_0.indexeddb.leveldb" → "https://example.com" (port 0: the default). */
export function chromiumIdbOrigin(folder: string): string | null {
  const m = /^(https?)_(.+)_(\d+)\.indexeddb\.(leveldb|blob)$/.exec(folder);
  if (!m) return null;
  const port = m[3] === "0" ? "" : `:${m[3]}`;
  return plainOrigin(`${m[1]}://${m[2]}${port}`);
}

function chromiumOrigins(dir: string): OriginInfo[] {
  const byOrigin = new Map<string, OriginInfo>();
  for (const [origin, items] of chromiumLocalAll(dir)) {
    byOrigin.set(origin, { origin, local: items.length, idb: [], bytes: items.reduce((n, i) => n + (i.key.length + i.value.length) * 2, 0) });
  }
  const idbRoot = path.join(dir, "Default", "IndexedDB");
  let folders: string[] = [];
  try {
    folders = fs.readdirSync(idbRoot);
  } catch {
    /* none yet */
  }
  for (const folder of folders) {
    const origin = chromiumIdbOrigin(folder);
    if (!origin) continue;
    const info = byOrigin.get(origin) ?? { origin, local: null, idb: [], bytes: 0 };
    info.idb = null; // names live inside LevelDB's IndexedDB encoding: shown while running
    info.bytes += dirSize(path.join(idbRoot, folder));
    byOrigin.set(origin, info);
  }
  return [...byOrigin.values()];
}

/* ------------------------------------------------------------ running: a tab on the origin */

/** Opens the origin in a new tab without loading the site, runs `fn` there, closes the tab. */
async function onOrigin<T>(context: BrowserContext, origin: string, fn: (page: Page) => Promise<T>): Promise<T> {
  // A tab already on that site: run there, nothing opens.
  const open = context.pages().find((pg) => !pg.isClosed() && originOfUrl(pg.url()) === origin);
  if (open) return fn(open);
  const page = await backgroundPage(context);
  try {
    await page.route("**/*", (route) => {
      const r = route.request();
      if (r.isNavigationRequest() && r.frame() === page.mainFrame()) {
        return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><title>Camou Manager</title>" });
      }
      return route.abort();
    });
    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: 20_000 });
    return await fn(page);
  } finally {
    await page.close().catch(() => undefined);
  }
}

function originOfUrl(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** A new tab that does not take the user's focus where the browser allows it (Chromium). */
async function backgroundPage(context: BrowserContext): Promise<Page> {
  const any = context.pages()[0];
  if (any) {
    const cdp = await context.newCDPSession(any).catch(() => null);
    if (cdp) {
      try {
        const opened = context.waitForEvent("page", { timeout: 10_000 });
        await cdp.send("Target.createTarget", { url: "about:blank", background: true });
        return await opened;
      } catch {
        // Not Chromium, or refused: an ordinary tab.
      } finally {
        await cdp.detach().catch(() => undefined);
      }
    }
  }
  return context.newPage();
}

function live(id: unknown) {
  const s = launch.liveSession(id);
  if (!s) throw new RpcError("open the profile to change its site data", "not_running");
  return s;
}

/* ------------------------------------------------------------ API */

export interface Params {
  id?: unknown;
  engine?: unknown;
  dir?: unknown;
  origin?: unknown;
}

export function origins(p: Params): { origins: OriginInfo[]; live: boolean } {
  const engine = engineOf(p.engine);
  const dir = dirOf(p.dir);
  // While the browser runs its files are still readable: what it has not written yet is missing.
  const list = !fs.existsSync(dir) ? [] : engine === "camoucat" ? firefoxOrigins(dir) : chromiumOrigins(dir);
  list.sort((a, b) => b.bytes - a.bytes || a.origin.localeCompare(b.origin));
  return { origins: list, live: launch.liveSession(p.id) !== null };
}

export async function localGet(p: Params): Promise<{ items: { key: string; value: string }[]; live: boolean }> {
  const origin = originOf(p.origin);
  const s = launch.liveSession(p.id);
  if (s) {
    const items = await onOrigin(s.context, origin, (page) =>
      page.evaluate(() => Object.keys(localStorage).map((key) => ({ key, value: localStorage.getItem(key) ?? "" }))),
    );
    return { items, live: true };
  }
  if (launch.inUse(p.id)) throw new RpcError("the profile is starting or closing", "busy");
  const engine = engineOf(p.engine);
  const dir = dirOf(p.dir);
  let items: { key: string; value: string }[] = [];
  if (engine === "camoucat") {
    const folder = fs.existsSync(path.join(dir, "storage", "default"))
      ? fs.readdirSync(path.join(dir, "storage", "default")).find((f) => firefoxOrigin(f) === origin)
      : undefined;
    items = folder ? (firefoxLocal(path.join(dir, "storage", "default", folder)) ?? []) : [];
  } else {
    items = chromiumLocalAll(dir).get(origin) ?? [];
  }
  return { items: items.sort((a, b) => a.key.localeCompare(b.key)), live: false };
}

export async function localSet(p: Params & { set?: unknown; remove?: unknown; clear?: unknown }) {
  const origin = originOf(p.origin);
  const s = live(p.id);
  const set = p.set && typeof p.set === "object" && !Array.isArray(p.set) ? Object.entries(p.set as Record<string, unknown>).map(([k, v]) => [k, String(v)]) : [];
  const remove = Array.isArray(p.remove) ? p.remove.map(String) : [];
  const clear = p.clear === true;
  return onOrigin(s.context, origin, (page) =>
    page.evaluate(
      ({ set, remove, clear }) => {
        if (clear) localStorage.clear();
        for (const k of remove) localStorage.removeItem(k);
        for (const [k, v] of set) localStorage.setItem(k, v);
        return { count: localStorage.length };
      },
      { set, remove, clear },
    ),
  );
}

/* ------------------------------------------------------------ IndexedDB (running) */

export interface StoreInfo {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  count: number;
  indexes: { name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }[];
}

/**
 * The page side of IndexedDB access. Values cross as JSON with tags for what
 * JSON cannot hold ({"$date": iso}, {"$bytes": base64}, {"$bigint": "1"},
 * {"$undefined": true}, {"$map": [[k, v]]}, {"$set": [v]}, {"$blob": {size, type}}),
 * so an edited record goes back as the same types.
 */
const PAGE_LIB = `(() => {
  const MAX_BYTES = 65536;
  const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); };
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const enc = (v, seen = new Set()) => {
    if (v === undefined) return { $undefined: true };
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : { $number: String(v) };
    if (typeof v === "bigint") return { $bigint: v.toString() };
    if (v instanceof Date) return { $date: isNaN(v) ? null : v.toISOString() };
    if (v instanceof ArrayBuffer) return { $bytes: b64(new Uint8Array(v.slice(0, MAX_BYTES))), size: v.byteLength };
    if (ArrayBuffer.isView(v)) return { $bytes: b64(new Uint8Array(v.buffer, v.byteOffset, Math.min(v.byteLength, MAX_BYTES))), size: v.byteLength, type: v.constructor.name };
    if (typeof Blob !== "undefined" && v instanceof Blob) return { $blob: { size: v.size, type: v.type } };
    if (typeof v !== "object") return String(v);
    if (seen.has(v)) return { $cycle: true };
    seen.add(v);
    try {
      if (v instanceof Map) return { $map: [...v].map(([k, x]) => [enc(k, seen), enc(x, seen)]) };
      if (v instanceof Set) return { $set: [...v].map((x) => enc(x, seen)) };
      if (Array.isArray(v)) return v.map((x) => enc(x, seen));
      const o = {};
      for (const k of Object.keys(v)) o[k] = enc(v[k], seen);
      return o;
    } finally { seen.delete(v); }
  };
  const dec = (v) => {
    if (Array.isArray(v)) return v.map(dec);
    if (!v || typeof v !== "object") return v;
    if ("$undefined" in v) return undefined;
    if ("$number" in v) return Number(v.$number);
    if ("$bigint" in v) return BigInt(v.$bigint);
    if ("$date" in v) return new Date(v.$date);
    if ("$bytes" in v) { const u = unb64(v.$bytes); if (v.size > u.length) throw new Error("a value shown cut short cannot be written back"); const T = globalThis[v.type]; return T && T !== Uint8Array && T.BYTES_PER_ELEMENT ? new T(u.buffer) : v.type === "Uint8Array" ? u : u.buffer; }
    if ("$map" in v) return new Map(v.$map.map(([k, x]) => [dec(k), dec(x)]));
    if ("$set" in v) return new Set(v.$set.map(dec));
    if ("$blob" in v) throw new Error("files and blobs cannot be written back");
    const o = {};
    for (const k of Object.keys(v)) o[k] = dec(v[k]);
    return o;
  };
  const req = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const open = (name) => new Promise((ok, no) => {
    const r = indexedDB.open(name);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
    r.onblocked = () => no(new Error("the database is in use by another tab"));
    // A name that does not exist would be created: refuse instead. Firefox keeps an empty
    // version-0 database after the abort, so remove that again.
    r.onupgradeneeded = (e) => {
      r.transaction.abort();
      if (e.oldVersion === 0) r.onerror = () => { indexedDB.deleteDatabase(name); no(new Error("no such database")); };
      else no(new Error("no such database"));
    };
  });
  return { enc, dec, req, open };
})()`;

/** The page's own error, without Playwright's prefix and the browser's stack. */
function pageError(e: unknown): RpcError {
  const msg = (e instanceof Error ? e.message : String(e)).replace(/^page\.evaluate:\s*/, "").replace(/^(Error|DOMException|[A-Za-z]+Error):\s*/, "");
  return new RpcError(msg.split("\n")[0].trim() || "the browser refused", "site_data");
}

async function inPage<T>(page: Page, body: string, arg: unknown): Promise<T> {
  // One expression sent through the browser's debugging channel: no eval inside the page, so a
  // site's Content-Security-Policy does not stop it when it runs in the user's own tab.
  const expr = `(async () => { const L = ${PAGE_LIB}; const arg = ${JSON.stringify(arg ?? null)}; ${body} })()`;
  return (page.evaluate(expr) as Promise<T>).catch((e) => {
    throw pageError(e);
  }) as Promise<T>;
}

export async function idbList(p: Params): Promise<{ databases: { name: string; version: number; stores: StoreInfo[] }[] }> {
  const origin = originOf(p.origin);
  const s = live(p.id);
  return onOrigin(s.context, origin, (page) =>
    inPage(
      page,
      `
      const out = [];
      for (const d of await indexedDB.databases()) {
        // Version 0: an empty leftover, not a database the site made.
        if (!d.version) continue;
        let db;
        try { db = await L.open(d.name); } catch (e) { if (e.message === "no such database") continue; throw e; }
        try {
          const stores = [];
          const names = [...db.objectStoreNames];
          if (names.length) {
            const t = db.transaction(names, "readonly");
            for (const n of names) {
              const st = t.objectStore(n);
              const indexes = [...st.indexNames].map((i) => { const x = st.index(i); return { name: x.name, keyPath: x.keyPath, unique: x.unique, multiEntry: x.multiEntry }; });
              stores.push({ name: n, keyPath: st.keyPath, autoIncrement: st.autoIncrement, count: await L.req(st.count()), indexes });
            }
          }
          out.push({ name: d.name, version: db.version, stores });
        } finally { db.close(); }
      }
      return { databases: out.sort((a, b) => a.name.localeCompare(b.name)) };
    `,
      null,
    ),
  );
}

export async function idbRead(p: Params & { db?: unknown; store?: unknown; offset?: unknown; limit?: unknown }) {
  const origin = originOf(p.origin);
  const s = live(p.id);
  const arg = {
    db: String(p.db ?? ""),
    store: String(p.store ?? ""),
    offset: typeof p.offset === "number" && p.offset > 0 ? Math.floor(p.offset) : 0,
    limit: typeof p.limit === "number" ? Math.min(500, Math.max(1, Math.floor(p.limit))) : 50,
  };
  return onOrigin(s.context, origin, (page) =>
    inPage<{ total: number; records: { key: unknown; value: unknown }[] }>(
      page,
      `
      const db = await L.open(arg.db);
      try {
        const st = db.transaction(arg.store, "readonly").objectStore(arg.store);
        const total = await L.req(st.count());
        const records = [];
        await new Promise((ok, no) => {
          const c = st.openCursor();
          let skipped = arg.offset === 0;
          c.onerror = () => no(c.error);
          c.onsuccess = () => {
            const cur = c.result;
            if (!cur || records.length >= arg.limit) return ok();
            if (!skipped) { skipped = true; cur.advance(arg.offset); return; }
            records.push({ key: L.enc(cur.primaryKey), value: L.enc(cur.value) });
            cur.continue();
          };
        });
        return { total, records };
      } finally { db.close(); }
    `,
      arg,
    ),
  );
}

export async function idbWrite(
  p: Params & { db?: unknown; store?: unknown; put?: unknown; delete?: unknown; clear?: unknown; deleteDatabase?: unknown },
) {
  const origin = originOf(p.origin);
  const s = live(p.id);
  const arg = {
    db: String(p.db ?? ""),
    store: String(p.store ?? ""),
    put: Array.isArray(p.put) ? p.put.slice(0, 10_000) : [],
    del: Array.isArray(p.delete) ? p.delete.slice(0, 10_000) : [],
    clear: p.clear === true,
    dropDb: p.deleteDatabase === true,
  };
  return onOrigin(s.context, origin, (page) =>
    inPage<{ ok: true }>(
      page,
      `
      if (arg.dropDb) {
        await new Promise((ok, no) => { const r = indexedDB.deleteDatabase(arg.db); r.onsuccess = ok; r.onerror = () => no(r.error); r.onblocked = () => no(new Error("the database is in use by another tab")); });
        return { ok: true };
      }
      const db = await L.open(arg.db);
      try {
        const t = db.transaction(arg.store, "readwrite");
        const st = t.objectStore(arg.store);
        if (arg.clear) st.clear();
        for (const k of arg.del) st.delete(L.dec(k));
        for (const r of arg.put) {
          const value = L.dec(r.value);
          if (st.keyPath === null) st.put(value, L.dec(r.key)); else st.put(value);
        }
        await new Promise((ok, no) => { t.oncomplete = ok; t.onerror = () => no(t.error); t.onabort = () => no(t.error ?? new Error("aborted")); });
        return { ok: true };
      } finally { db.close(); }
    `,
      arg,
    ),
  );
}
