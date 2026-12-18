// Bookmarks in the browsers' own stores, written while the browser is closed:
// Chromium's "Default/Bookmarks" (JSON with an MD5 checksum) and Firefox's
// places.sqlite. Used for the group's shared folder at each launch, for
// carrying bookmarks across an engine switch and for imports.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Root = "bar" | "other";

export interface Mark {
  title: string;
  url: string;
  /** Folder names from the root down; empty for the root itself. */
  folders: string[];
  root: Root;
}

/** The folder the app owns on the bookmarks bar: rewritten at every launch. */
export interface Managed {
  name: string;
  marks: Mark[];
}

const WOLF_MANAGED_GUID = "c0a1f0de-ca70-4b0c-8a7e-000000000001";
const CAT_MANAGED_GUID = "camou_group0";

/* ------------------------------------------------------------ input */

/** Cleans a list from the app: [{title, url, folder?: "a/b"}]. */
export function marksOf(v: unknown, root: Root = "bar"): Mark[] {
  if (!Array.isArray(v)) return [];
  const out: Mark[] = [];
  for (const b of v.slice(0, 5000)) {
    if (!b || typeof b !== "object") continue;
    const o = b as Record<string, unknown>;
    const url = normalUrl(o.url);
    if (!url) continue;
    const folder = typeof o.folder === "string" ? o.folder : Array.isArray(o.folders) ? o.folders.join("/") : "";
    out.push({
      title: typeof o.title === "string" && o.title.trim() ? o.title.trim().slice(0, 500) : url,
      url,
      folders: folder.split("/").map((s) => s.trim()).filter(Boolean).slice(0, 20),
      root: o.root === "other" ? "other" : root,
    });
  }
  return out;
}

function normalUrl(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  try {
    const u = new URL(v.trim());
    if (!["http:", "https:", "ftp:", "file:", "about:", "chrome:", "javascript:"].includes(u.protocol)) return null;
    return u.href; // percent-encodes, punycode hosts: ASCII only
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------ Chromium */

interface WolfNode {
  id: string;
  guid: string;
  name: string;
  type: "url" | "folder";
  url?: string;
  children?: WolfNode[];
  date_added: string;
  date_last_used: string;
  date_modified?: string;
  [k: string]: unknown;
}

interface WolfFile {
  checksum: string;
  roots: Record<string, WolfNode>;
  version: number;
  [k: string]: unknown;
}

const WOLF_ROOTS: [string, string, string, string][] = [
  ["bookmark_bar", "1", "Bookmarks bar", "0bc5d13f-2cba-5d74-951f-3f233fe6c908"],
  ["other", "2", "Other bookmarks", "82b081ec-3dd3-529c-8475-ab6c344590dd"],
  ["synced", "3", "Mobile bookmarks", "4cf2e351-0e85-532b-bb37-df045d8f8d0f"],
];

/** Microseconds since 1601 (Windows FILETIME epoch), as Chromium stores. */
function wolfTime(): string {
  return String((BigInt(Date.now()) + 11644473600000n) * 1000n);
}

function wolfFile(dir: string): string {
  return path.join(dir, "Default", "Bookmarks");
}

function readWolf(dir: string): WolfFile {
  try {
    const f = JSON.parse(fs.readFileSync(wolfFile(dir), "utf8")) as WolfFile;
    if (f && f.roots && typeof f.roots === "object") {
      for (const [key, id, name, guid] of WOLF_ROOTS) {
        f.roots[key] ??= { id, guid, name, type: "folder", children: [], date_added: wolfTime(), date_last_used: "0", date_modified: "0" };
        f.roots[key].children ??= [];
      }
      return f;
    }
  } catch {
    /* none yet, or unreadable: start over (Chromium would too) */
  }
  const roots: Record<string, WolfNode> = {};
  for (const [key, id, name, guid] of WOLF_ROOTS) {
    roots[key] = { id, guid, name, type: "folder", children: [], date_added: wolfTime(), date_last_used: "0", date_modified: "0" };
  }
  return { checksum: "", roots, version: 1 };
}

/** Chromium's checksum: MD5 over id, UTF-16LE title, type and URL, depth first. */
export function wolfChecksum(f: WolfFile): string {
  const md5 = createHash("md5");
  const walk = (n: WolfNode) => {
    md5.update(n.id, "utf8");
    md5.update(Buffer.from(n.name ?? "", "utf16le"));
    if (n.type === "url") {
      md5.update("url", "utf8");
      md5.update(n.url ?? "", "utf8");
    } else {
      md5.update("folder", "utf8");
      for (const c of n.children ?? []) walk(c);
    }
  };
  for (const [key] of WOLF_ROOTS) if (f.roots[key]) walk(f.roots[key]);
  return md5.digest("hex");
}

function writeWolf(dir: string, f: WolfFile) {
  f.checksum = wolfChecksum(f);
  const file = wolfFile(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.camou-tmp`;
  fs.writeFileSync(tmp, JSON.stringify(f, null, 3), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function wolfMaxId(f: WolfFile): number {
  let max = 0;
  const walk = (n: WolfNode) => {
    max = Math.max(max, Number(n.id) || 0);
    n.children?.forEach(walk);
  };
  Object.values(f.roots).forEach(walk);
  return max;
}

function wolfInsert(f: WolfFile, parent: WolfNode, marks: Mark[]) {
  let next = wolfMaxId(f) + 1;
  const now = wolfTime();
  for (const m of marks) {
    let at = parent;
    for (const name of m.folders) {
      let sub = at.children!.find((c) => c.type === "folder" && c.name === name);
      if (!sub) {
        sub = { id: String(next++), guid: randomUUID(), name, type: "folder", children: [], date_added: now, date_last_used: "0", date_modified: now };
        at.children!.push(sub);
      }
      at = sub;
    }
    if (at.children!.some((c) => c.type === "url" && c.url === m.url)) continue;
    at.children!.push({ id: String(next++), guid: randomUUID(), name: m.title, type: "url", url: m.url, date_added: now, date_last_used: "0" });
  }
}

function syncWolf(dir: string, managed: Managed | null) {
  const f = readWolf(dir);
  const bar = f.roots.bookmark_bar;
  const at = bar.children!.findIndex((c) => c.guid === WOLF_MANAGED_GUID);
  if (!managed || !managed.marks.length) {
    if (at < 0) return;
    bar.children!.splice(at, 1);
  } else {
    const folder: WolfNode =
      at >= 0
        ? bar.children![at]
        : { id: String(wolfMaxId(f) + 1), guid: WOLF_MANAGED_GUID, name: "", type: "folder", children: [], date_added: wolfTime(), date_last_used: "0", date_modified: "0" };
    folder.name = managed.name;
    folder.children = [];
    folder.date_modified = wolfTime();
    if (at < 0) bar.children!.unshift(folder);
    wolfInsert(f, folder, managed.marks);
  }
  writeWolf(dir, f);
}

function readWolfMarks(dir: string): Mark[] {
  let f: WolfFile;
  try {
    f = JSON.parse(fs.readFileSync(wolfFile(dir), "utf8")) as WolfFile;
  } catch {
    return [];
  }
  return chromiumMarks(f);
}

/** The bookmarks of any Chromium "Bookmarks" file (Chrome, Edge, Brave...). */
export function chromiumMarks(f: { roots?: Record<string, WolfNode> }): Mark[] {
  const out: Mark[] = [];
  const walk = (n: WolfNode, folders: string[], root: Root) => {
    if (n.guid === WOLF_MANAGED_GUID) return; // the group's folder comes back by itself
    if (n.type === "url") {
      const url = normalUrl(n.url);
      if (url) out.push({ title: n.name || url, url, folders, root });
    } else for (const c of n.children ?? []) walk(c, folders.concat(n.name), root);
  };
  for (const [key, root] of [["bookmark_bar", "bar"], ["other", "other"], ["synced", "other"]] as const) {
    for (const c of f.roots?.[key]?.children ?? []) walk(c, [], root);
  }
  return out;
}

/* ------------------------------------------------------------ Firefox */

const CAT_ROOTS: Record<Root, string> = { bar: "toolbar_____", other: "unfiled_____" };

function catFile(dir: string): string {
  return path.join(dir, "places.sqlite");
}

export function hasPlaces(dir: string): boolean {
  return fs.existsSync(catFile(dir));
}

/** mozilla::HashString over bytes (the URL is ASCII once normalised). */
function mozHash(s: string, end = s.length): number {
  let h = 0;
  for (let i = 0; i < end; i++) {
    const rotated = ((h << 5) | (h >>> 27)) >>> 0;
    h = Math.imul(0x9e3779b9, (rotated ^ s.charCodeAt(i)) >>> 0) >>> 0;
  }
  return h;
}

/** Places' url_hash: the scheme's hash in the high 16 bits, then the URL's. */
export function urlHash(url: string): number {
  const spec = url.slice(0, 1500);
  const str = mozHash(spec);
  const colon = url.indexOf(":");
  if (colon < 0 || colon >= 20) return str;
  return (mozHash(url, colon) & 0xffff) * 2 ** 32 + str;
}

function catGuid(): string {
  return randomBytes(9).toString("base64url");
}

function revHost(host: string): string {
  return host.split("").reverse().join("") + ".";
}

class Places {
  db: DatabaseSync;
  placeCols: Set<string>;
  hasOrigins: boolean;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.placeCols = new Set((this.db.prepare("PRAGMA table_info(moz_places)").all() as { name: string }[]).map((r) => r.name));
    this.hasOrigins = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'moz_origins'").get();
  }
  close() {
    this.db.close();
  }
  idOf(guid: string): number | null {
    const r = this.db.prepare("SELECT id FROM moz_bookmarks WHERE guid = ?").get(guid) as { id: number } | undefined;
    return r?.id ?? null;
  }
  nextPosition(parent: number): number {
    const r = this.db.prepare("SELECT COALESCE(MAX(position) + 1, 0) AS p FROM moz_bookmarks WHERE parent = ?").get(parent) as { p: number };
    return r.p;
  }
  now(): number {
    return Date.now() * 1000;
  }
  folder(parent: number, title: string, guid = catGuid(), position?: number): number {
    const now = this.now();
    const r = this.db
      .prepare(
        "INSERT INTO moz_bookmarks (type, fk, parent, position, title, dateAdded, lastModified, guid, syncChangeCounter) VALUES (2, NULL, ?, ?, ?, ?, ?, ?, 1)",
      )
      .run(parent, position ?? this.nextPosition(parent), title, now, now, guid);
    return Number(r.lastInsertRowid);
  }
  childFolder(parent: number, title: string): number {
    const r = this.db.prepare("SELECT id FROM moz_bookmarks WHERE parent = ? AND type = 2 AND title = ?").get(parent, title) as { id: number } | undefined;
    return r?.id ?? this.folder(parent, title);
  }
  origin(u: URL): number | null {
    if (!this.hasOrigins) return null;
    const prefix = `${u.protocol}//`;
    const host = u.host;
    const r = this.db.prepare("SELECT id FROM moz_origins WHERE prefix = ? AND host = ?").get(prefix, host) as { id: number } | undefined;
    if (r) return r.id;
    return Number(this.db.prepare("INSERT INTO moz_origins (prefix, host, frecency) VALUES (?, ?, 1)").run(prefix, host).lastInsertRowid);
  }
  place(url: string, title: string): number {
    const hash = urlHash(url);
    const r = this.db.prepare("SELECT id FROM moz_places WHERE url_hash = ? AND url = ?").get(hash, url) as { id: number } | undefined;
    if (r) return r.id;
    const u = new URL(url);
    const cols: Record<string, unknown> = {
      url,
      title,
      rev_host: revHost(u.hostname),
      hidden: 0,
      typed: 0,
      frecency: 1,
      guid: catGuid(),
      foreign_count: 0,
      url_hash: hash,
    };
    if (this.placeCols.has("origin_id")) cols.origin_id = u.hostname ? this.origin(u) : null;
    if (this.placeCols.has("recalc_frecency")) cols.recalc_frecency = 1;
    if (this.placeCols.has("recalc_alt_frecency")) cols.recalc_alt_frecency = 1;
    const keys = Object.keys(cols).filter((k) => this.placeCols.has(k));
    const sql = `INSERT INTO moz_places (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`;
    return Number(this.db.prepare(sql).run(...(keys.map((k) => cols[k]) as (string | number | null)[])).lastInsertRowid);
  }
  bookmark(parent: number, m: Mark) {
    const place = this.place(m.url, m.title);
    if (this.db.prepare("SELECT 1 FROM moz_bookmarks WHERE parent = ? AND type = 1 AND fk = ?").get(parent, place)) return;
    const now = this.now();
    this.db
      .prepare(
        "INSERT INTO moz_bookmarks (type, fk, parent, position, title, dateAdded, lastModified, guid, syncChangeCounter) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 1)",
      )
      .run(place, parent, this.nextPosition(parent), m.title, now, now, catGuid());
    this.db.prepare("UPDATE moz_places SET foreign_count = foreign_count + 1 WHERE id = ?").run(place);
  }
  insert(parent: number, marks: Mark[]) {
    for (const m of marks) {
      let at = parent;
      for (const name of m.folders) at = this.childFolder(at, name);
      this.bookmark(at, m);
    }
  }
  /** Removes everything under a folder (not the folder). */
  empty(folder: number) {
    const kids = this.db.prepare("SELECT id, type, fk FROM moz_bookmarks WHERE parent = ?").all(folder) as { id: number; type: number; fk: number | null }[];
    for (const k of kids) {
      if (k.type === 2) this.empty(k.id);
      if (k.fk !== null) this.db.prepare("UPDATE moz_places SET foreign_count = MAX(foreign_count - 1, 0) WHERE id = ?").run(k.fk);
      this.db.prepare("DELETE FROM moz_bookmarks WHERE id = ?").run(k.id);
    }
  }
  remove(id: number) {
    const r = this.db.prepare("SELECT parent, position FROM moz_bookmarks WHERE id = ?").get(id) as { parent: number; position: number };
    this.empty(id);
    this.db.prepare("DELETE FROM moz_bookmarks WHERE id = ?").run(id);
    this.db.prepare("UPDATE moz_bookmarks SET position = position - 1 WHERE parent = ? AND position > ?").run(r.parent, r.position);
  }
  tx(f: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      f();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}

function syncCat(dir: string, managed: Managed | null) {
  if (!hasPlaces(dir)) return;
  const pl = new Places(catFile(dir));
  try {
    pl.tx(() => {
      const existing = pl.idOf(CAT_MANAGED_GUID);
      if (!managed || !managed.marks.length) {
        if (existing !== null) pl.remove(existing);
        return;
      }
      const toolbar = pl.idOf(CAT_ROOTS.bar);
      if (toolbar === null) return;
      let folder = existing;
      if (folder === null) {
        pl.db.prepare("UPDATE moz_bookmarks SET position = position + 1 WHERE parent = ?").run(toolbar);
        folder = pl.folder(toolbar, managed.name, CAT_MANAGED_GUID, 0);
      } else {
        pl.db.prepare("UPDATE moz_bookmarks SET title = ?, lastModified = ? WHERE id = ?").run(managed.name, pl.now(), folder);
        pl.empty(folder);
      }
      pl.insert(folder, managed.marks.map((m) => ({ ...m, root: "bar" as const })));
    });
  } finally {
    pl.close();
  }
}

function readCatMarks(dir: string): Mark[] {
  if (!hasPlaces(dir)) return [];
  return firefoxMarks(catFile(dir));
}

/** Bookmarks every new Firefox profile comes with: not worth carrying. */
function firefoxDefault(url: string): boolean {
  return (
    url.includes("utm_medium=default-bookmarks") ||
    /^https:\/\/www\.mozilla\.org\/([a-z]{2}(-[A-Z]{2})?\/)?(firefox\/(central|customize|help|about|community)|contribute\/$|about\/$)/.test(url) ||
    /^https:\/\/support\.mozilla\.org\/[^?]*(products\/firefox|kb\/customize-firefox)/.test(url)
  );
}

/** The bookmarks of any Firefox places.sqlite (copied first: a running Firefox locks it). */
export function firefoxMarks(file: string): Mark[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT b.id, b.type, b.parent, b.title, b.guid, b.position, p.url FROM moz_bookmarks b LEFT JOIN moz_places p ON p.id = b.fk ORDER BY b.parent, b.position",
      )
      .all() as { id: number; type: number; parent: number; title: string | null; guid: string; url: string | null }[];
    const kids = new Map<number, typeof rows>();
    for (const r of rows) {
      if (!kids.has(r.parent)) kids.set(r.parent, []);
      kids.get(r.parent)!.push(r);
    }
    const out: Mark[] = [];
    const walk = (id: number, folders: string[], root: Root) => {
      for (const r of kids.get(id) ?? []) {
        if (r.guid === CAT_MANAGED_GUID) continue;
        if (r.type === 2) walk(r.id, folders.concat(r.title ?? ""), root);
        else if (r.type === 1 && r.url && !r.url.startsWith("place:") && !firefoxDefault(r.url)) {
          const url = normalUrl(r.url);
          if (url) out.push({ title: r.title || url, url, folders, root });
        }
      }
    };
    const byGuid = new Map(rows.map((r) => [r.guid, r.id]));
    for (const [guid, root] of [["toolbar_____", "bar"], ["menu________", "other"], ["unfiled_____", "other"], ["mobile______", "other"]] as const) {
      const id = byGuid.get(guid);
      if (id !== undefined) walk(id, [], root);
    }
    return out;
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------ API */

export type EngineKind = "camouwolf" | "camoucat";

/** Puts the group's folder on the bookmarks bar (or takes it away). */
export function syncManaged(engine: EngineKind, dir: string, managed: Managed | null) {
  if (engine === "camouwolf") syncWolf(dir, managed);
  else syncCat(dir, managed);
}

/** The profile's own bookmarks (not the group's folder). */
export function read(engine: EngineKind, dir: string): Mark[] {
  return engine === "camouwolf" ? readWolfMarks(dir) : readCatMarks(dir);
}

/** Adds bookmarks where they were (bar or other, same folders), skipping ones already there. */
export function add(engine: EngineKind, dir: string, marks: Mark[]): number {
  if (!marks.length) return 0;
  if (engine === "camouwolf") {
    const f = readWolf(dir);
    const urls = () => {
      let n = 0;
      const walk = (x: WolfNode) => (x.type === "url" ? n++ : x.children?.forEach(walk));
      Object.values(f.roots).forEach(walk);
      return n;
    };
    const before = urls();
    for (const root of ["bar", "other"] as const) {
      wolfInsert(f, root === "bar" ? f.roots.bookmark_bar : f.roots.other, marks.filter((m) => m.root === root));
    }
    writeWolf(dir, f);
    return urls() - before;
  }
  if (!hasPlaces(dir)) throw new Error("the Firefox profile has no bookmarks database yet");
  const pl = new Places(catFile(dir));
  try {
    const count = () => (pl.db.prepare("SELECT COUNT(*) AS n FROM moz_bookmarks WHERE type = 1").get() as { n: number }).n;
    const before = count();
    pl.tx(() => {
      for (const root of ["bar", "other"] as const) {
        const id = pl.idOf(CAT_ROOTS[root]);
        if (id !== null) pl.insert(id, marks.filter((m) => m.root === root));
      }
    });
    return count() - before;
  } finally {
    pl.close();
  }
}
