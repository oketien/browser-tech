/**
 * What a profile's browser keeps on disk, by kind, for the two engines:
 * clear cookies, history, cache, site storage, sessions or downloads while
 * the browser is closed. Chromium keeps one kind per file or folder; Firefox
 * keeps history and bookmarks in one database (places.sqlite), so history is
 * cleared with SQL to leave the bookmarks.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR } from "./config.js";
import { RpcError } from "./errors.js";

export const KINDS = ["cookies", "history", "cache", "siteData", "sessions", "downloads"] as const;
export type Kind = (typeof KINDS)[number];

/** Paths relative to the user data dir; "*" is any one Chromium profile folder. */
const CHROMIUM: Record<Kind, string[]> = {
  cookies: ["*/Cookies", "*/Cookies-journal", "*/Network/Cookies", "*/Network/Cookies-journal", "*/Extension Cookies", "*/Extension Cookies-journal"],
  history: [
    "*/History",
    "*/History-journal",
    "*/Visited Links",
    "*/Top Sites",
    "*/Top Sites-journal",
    "*/Shortcuts",
    "*/Shortcuts-journal",
    "*/Network Action Predictor",
    "*/Network Action Predictor-journal",
    "*/History Provider Cache",
  ],
  cache: [
    "*/Cache",
    "*/Code Cache",
    "*/GPUCache",
    "*/DawnCache",
    "*/DawnGraphiteCache",
    "*/DawnWebGPUCache",
    "*/Service Worker/CacheStorage",
    "*/Service Worker/ScriptCache",
    "GrShaderCache",
    "GraphiteDawnCache",
    "ShaderCache",
    "component_crx_cache",
  ],
  siteData: [
    "*/Local Storage",
    "*/Session Storage",
    "*/IndexedDB",
    "*/Service Worker",
    "*/WebStorage",
    "*/File System",
    "*/databases",
    "*/Storage",
    "*/shared_proto_db",
  ],
  // Sessions_Encrypted: the tab records again (newer Chromium), encrypted with the fixed key Camouwolf runs with.
  sessions: ["*/Sessions", "*/Sessions_Encrypted", "*/Current Session", "*/Current Tabs", "*/Last Session", "*/Last Tabs"],
  downloads: [],
};

/** Paths relative to the Firefox profile folder. */
const FIREFOX: Record<Kind, string[]> = {
  cookies: ["cookies.sqlite", "cookies.sqlite-wal", "cookies.sqlite-shm"],
  history: ["formhistory.sqlite", "formhistory.sqlite-wal", "formhistory.sqlite-shm"],
  cache: ["cache2", "startupCache", "thumbnails", "jumpListCache", "shader-cache"],
  siteData: ["storage", "webappsstore.sqlite", "webappsstore.sqlite-wal", "webappsstore.sqlite-shm"],
  sessions: ["sessionstore.jsonlz4", "sessionstore-backups"],
  downloads: [],
};

function chromiumProfileFolders(dir: string): string[] {
  const names = new Set(["Default"]);
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && /^(Profile \d+|Guest Profile|System Profile)$/.test(e.name)) names.add(e.name);
    }
  } catch {
    /* no data yet */
  }
  return [...names];
}

function expand(engine: string, dir: string, rel: string): string[] {
  if (engine === "camouwolf" && rel.startsWith("*/")) {
    return chromiumProfileFolders(dir).map((p) => path.join(dir, p, rel.slice(2)));
  }
  return [path.join(dir, rel)];
}

function sizeOf(p: string): number {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const name of fs.readdirSync(p)) total += sizeOf(path.join(p, name));
  return total;
}

/**
 * Firefox: history out of places.sqlite, bookmarks kept, and the icons of the
 * pages that are gone out of favicons.sqlite (it lists their full addresses).
 */
function clearFirefoxHistory(dir: string): number {
  const file = path.join(dir, "places.sqlite");
  if (!fs.existsSync(file)) return 0;
  const icons = path.join(dir, "favicons.sqlite");
  const withIcons = fs.existsSync(icons);
  const before = sizeOf(file) + (withIcons ? sizeOf(icons) : 0);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 3000");
    if (withIcons) db.prepare("ATTACH DATABASE ? AS favicons").run(icons);
    db.exec("BEGIN");
    db.exec("DELETE FROM moz_historyvisits");
    db.exec("DELETE FROM moz_inputhistory");
    try {
      db.exec("DELETE FROM moz_places_metadata");
    } catch {
      /* older schema */
    }
    const keepBookmarked = "DELETE FROM moz_places WHERE id NOT IN (SELECT fk FROM moz_bookmarks WHERE fk IS NOT NULL)";
    try {
      db.exec(`${keepBookmarked} AND id NOT IN (SELECT place_id FROM moz_annos)`);
    } catch {
      db.exec(keepBookmarked);
    }
    db.exec("UPDATE moz_places SET visit_count = 0, last_visit_date = NULL, frecency = 0");
    // Firefox drops an origin with its last page through TEMP triggers of its own connection, which
    // this one does not have: the visited sites would stay (and feed the address bar's autofill).
    try {
      db.exec("DELETE FROM moz_origins WHERE id NOT IN (SELECT origin_id FROM moz_places WHERE origin_id IS NOT NULL)");
    } catch {
      /* older schema */
    }
    if (withIcons) clearFirefoxIcons(db);
    db.exec("COMMIT");
    db.exec("VACUUM");
    if (withIcons) db.exec("VACUUM favicons");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* nothing open */
    }
    throw e;
  } finally {
    db.close();
  }
  return Math.max(0, before - sizeOf(file) - (withIcons ? sizeOf(icons) : 0));
}

/** The icons of pages no longer in places.sqlite (attached as "favicons"), in its open transaction. */
function clearFirefoxIcons(db: DatabaseSync) {
  db.exec("DELETE FROM favicons.moz_pages_w_icons WHERE page_url NOT IN (SELECT url FROM main.moz_places WHERE url IS NOT NULL)");
  db.exec("DELETE FROM favicons.moz_icons_to_pages WHERE page_id NOT IN (SELECT id FROM favicons.moz_pages_w_icons)");
  // A site's own icon (/favicon.ico, "root") belongs to no page: it goes with the site's last page.
  let origins = new Set<string>();
  try {
    origins = new Set((db.prepare("SELECT prefix || host AS o FROM moz_origins").all() as { o: string }[]).map((r) => r.o));
  } catch {
    /* older schema: no site is kept */
  }
  const del = db.prepare("DELETE FROM favicons.moz_icons WHERE id = ?");
  const used = db.prepare("SELECT 1 FROM favicons.moz_icons_to_pages WHERE icon_id = ? LIMIT 1");
  for (const r of db.prepare("SELECT id, icon_url, root FROM favicons.moz_icons").all() as { id: number; icon_url: string; root: number }[]) {
    let keep: boolean;
    if (Number(r.root)) {
      try {
        const u = new URL(r.icon_url);
        keep = origins.has(`${u.protocol}//${u.host}`);
      } catch {
        keep = false;
      }
    } else {
      keep = used.get(r.id) !== undefined;
    }
    if (!keep) del.run(r.id);
  }
}

/** Folders must be inside the app's data dir. */
function inside(value: unknown, name: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new RpcError(`${name} must be an absolute path`, "bad_request");
  const resolved = path.resolve(value);
  const root = path.resolve(DATA_DIR);
  if (!resolved.startsWith(root + path.sep)) throw new RpcError(`${name} is outside the data folder`, "bad_request");
  return resolved;
}

export interface ClearParams {
  engine?: unknown;
  /** The browser's user data dir. */
  dir?: unknown;
  /** The profile's own downloads folder. */
  downloadsDir?: unknown;
  kinds?: unknown;
}

export function clear(p: ClearParams): { freed: number; removed: number; kinds: Kind[] } {
  const engine = String(p.engine);
  if (engine !== "camouwolf" && engine !== "camoucat") throw new RpcError(`unknown engine: ${engine}`, "bad_request");
  const dir = inside(p.dir, "dir");
  const kinds = (Array.isArray(p.kinds) ? p.kinds : []).filter((k): k is Kind => KINDS.includes(k as Kind));
  const table = engine === "camouwolf" ? CHROMIUM : FIREFOX;
  let freed = 0;
  let removed = 0;
  for (const kind of kinds) {
    const targets = table[kind].flatMap((rel) => expand(engine, dir, rel));
    if (kind === "downloads" && p.downloadsDir) {
      const d = inside(p.downloadsDir, "downloadsDir");
      if (fs.existsSync(d)) targets.push(...fs.readdirSync(d).map((n) => path.join(d, n)));
    }
    for (const t of targets) {
      if (!fs.existsSync(t)) continue;
      freed += sizeOf(t);
      fs.rmSync(t, { recursive: true, force: true });
      removed++;
    }
    if (kind === "history" && engine === "camoucat") freed += clearFirefoxHistory(dir);
  }
  return { freed, removed, kinds };
}

/** Size of each kind, to show before clearing. */
export function usage(p: ClearParams): Record<Kind | "total", number> {
  const engine = String(p.engine);
  if (engine !== "camouwolf" && engine !== "camoucat") throw new RpcError(`unknown engine: ${engine}`, "bad_request");
  const dir = inside(p.dir, "dir");
  const table = engine === "camouwolf" ? CHROMIUM : FIREFOX;
  const out = { total: sizeOf(dir) } as Record<Kind | "total", number>;
  for (const kind of KINDS) {
    out[kind] = table[kind].flatMap((rel) => expand(engine, dir, rel)).reduce((n, t) => n + sizeOf(t), 0);
  }
  if (engine === "camoucat") out.history += sizeOf(path.join(dir, "places.sqlite")) + sizeOf(path.join(dir, "favicons.sqlite"));
  if (p.downloadsDir) out.downloads = sizeOf(inside(p.downloadsDir, "downloadsDir"));
  return out;
}
