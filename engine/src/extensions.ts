/**
 * Extensions (group H): fetched from the Chrome Web Store (Camouwolf) or
 * addons.mozilla.org (Camoucat), or read from a .crx, .xpi, .zip or folder.
 * Each is unpacked under <data>/extensions/<entry>/<version>-<n>/ and loaded
 * by the browsers from there.
 *
 * An unpacked extension keeps its data only while its identity stays the
 * same: Chromium derives the id from the manifest's "key" (else from the
 * folder path, which changes with every update), Firefox reads it from
 * browser_specific_settings.gecko.id. So every package gets one: the store's
 * own key, taken from the .crx header, or one made once and kept by the app.
 *
 * It also reads what a manifest asks for that can take traffic past the
 * profile's proxy (73): the proxy API, WebRTC settings, native programs.
 */
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { listInstalled } from "./browsers.js";
import { DATA_DIR, TMP_DIR } from "./config.js";
import { downloadToFile } from "./download.js";
import { RpcError } from "./errors.js";
import { extractZip } from "./unzip.js";

export type Engine = "camouwolf" | "camoucat";
export type Source = "cws" | "amo" | "file";

export const EXT_ROOT = path.join(DATA_DIR, "extensions");
const UA = "camou-manager";
const CWS_UPDATE = "https://clients2.google.com/service/update2/crx";
const AMO_API = "https://addons.mozilla.org/api/v5/addons";

/* ------------------------------------------------------------ small helpers */

function str(v: unknown, name: string): string {
  if (typeof v !== "string" || !v.trim()) throw new RpcError(`${name} is required`, "bad_request");
  return v.trim();
}

function engineOf(v: unknown): Engine {
  if (v === "camouwolf" || v === "camoucat") return v;
  throw new RpcError("engine must be camouwolf or camoucat", "bad_request");
}

/** 1.2.10 > 1.2.9; missing parts count as 0; text parts compare as text. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.\-+]/);
  const pb = b.split(/[.\-+]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "0";
    const y = pb[i] ?? "0";
    const nx = Number(x);
    const ny = Number(y);
    const c = Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : x.localeCompare(y);
    if (c) return Math.sign(c);
  }
  return 0;
}

/** fetch, once more after a dropped connection (the stores' fronts drop some). */
async function request(url: string, headers: Record<string, string>, timeoutMs: number): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      const why = e instanceof Error ? ((e.cause as Error | undefined)?.message ?? e.message) : String(e);
      throw new RpcError(`could not reach ${new URL(url).host}: ${why}`, "network");
    }
  }
}

async function getJson(url: string, timeoutMs = 20_000): Promise<unknown> {
  const r = await request(url, { Accept: "application/json" }, timeoutMs);
  if (r.status === 404) throw new RpcError("the store has no such extension", "not_found");
  if (!r.ok) throw new RpcError(`${new URL(url).host} answered ${r.status}`, "network");
  return r.json();
}

async function getText(url: string, timeoutMs = 20_000): Promise<string> {
  const r = await request(url, {}, timeoutMs);
  if (!r.ok) throw new RpcError(`${new URL(url).host} answered ${r.status}`, "network");
  return r.text();
}

/** Chrome's version for the store (it serves what that version can run). */
function chromeVersion(): string {
  try {
    const v = listInstalled({ engine: "camouwolf" })[0]?.version;
    if (v && /^\d+(\.\d+){0,3}$/.test(v)) return v;
  } catch {
    /* no build yet */
  }
  return "140.0.0.0";
}

/** A translated AMO field: {"en-US": "...", "_default": "en-US"} or a plain string. */
function amoText(v: unknown, lang?: string): string {
  if (typeof v === "string") return v;
  if (!v || typeof v !== "object") return "";
  const o = v as Record<string, string | null>;
  const pick = (k: string | undefined | null) => (k && typeof o[k] === "string" ? (o[k] as string) : "");
  return pick(lang) || pick(o._default) || pick("en-US") || Object.values(o).find((x): x is string => typeof x === "string" && x !== o._default) || "";
}

/* ------------------------------------------------------------ store references */

const CWS_ID = /\b([a-p]{32})\b/;

/** A Chrome Web Store id from an id or any store link. */
export function cwsId(ref: string): string {
  const m = ref.trim().match(CWS_ID);
  if (!m) throw new RpcError("that is not a Chrome Web Store link or extension id", "bad_request");
  return m[1];
}

/** An AMO slug, numeric id or guid from a link or as typed. */
export function amoRef(ref: string): string {
  const t = ref.trim();
  const m = t.match(/addons\.mozilla\.org\/(?:[\w-]+\/)?(?:firefox|android)\/addon\/([^/?#]+)/i);
  if (m) return decodeURIComponent(m[1]);
  if (/^https?:/i.test(t)) throw new RpcError("that is not an addons.mozilla.org link", "bad_request");
  if (!t || /[\s/?#]/.test(t)) throw new RpcError("type an add-on's link, name in the link, or id", "bad_request");
  return t;
}

/** Chromium's id for a public key: the first 16 bytes of its SHA-256, as a-p. */
export function chromeIdOf(keyDer: Buffer): string {
  const hex = createHash("sha256").update(keyDer).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

/* ------------------------------------------------------------ CRX */

/** Fields of a protobuf message: number -> list of length-delimited values (others skipped). */
function protoFields(buf: Buffer): Map<number, Buffer[]> {
  const out = new Map<number, Buffer[]>();
  let i = 0;
  const varint = (): number => {
    let shift = 0;
    let n = 0;
    for (;;) {
      if (i >= buf.length) throw new RpcError("the .crx header is damaged", "bad_archive");
      const b = buf[i++];
      n += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return n;
      shift += 7;
    }
  };
  while (i < buf.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 2) {
      const len = varint();
      const v = buf.subarray(i, i + len);
      i += len;
      out.set(field, [...(out.get(field) ?? []), v]);
    } else if (wire === 0) varint();
    else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new RpcError("the .crx header is damaged", "bad_archive");
  }
  return out;
}

export interface Crx {
  /** Where the zip starts. */
  zipOffset: number;
  /** The extension's own public key (DER), whose hash is its id. */
  key: Buffer | null;
}

/** Read a CRX2 or CRX3 header. */
export function parseCrx(buf: Buffer): Crx {
  if (buf.length < 16 || buf.toString("latin1", 0, 4) !== "Cr24") throw new RpcError("not a .crx file", "bad_archive");
  const version = buf.readUInt32LE(4);
  if (version === 2) {
    const keyLen = buf.readUInt32LE(8);
    const sigLen = buf.readUInt32LE(12);
    return { zipOffset: 16 + keyLen + sigLen, key: buf.subarray(16, 16 + keyLen) };
  }
  if (version !== 3) throw new RpcError(`unknown .crx version ${version}`, "bad_archive");
  const headerLen = buf.readUInt32LE(8);
  const header = protoFields(buf.subarray(12, 12 + headerLen));
  // signed_header_data (10000) holds SignedData{crx_id (1)}: the key whose hash starts with it.
  const signed = header.get(10000)?.[0];
  const crxId = signed ? protoFields(signed).get(1)?.[0] : undefined;
  const proofs = [...(header.get(2) ?? []), ...(header.get(3) ?? [])].map((p) => protoFields(p).get(1)?.[0]).filter((k): k is Buffer => !!k);
  const key = proofs.find((k) => crxId && createHash("sha256").update(k).digest().subarray(0, 16).equals(crxId)) ?? null;
  return { zipOffset: 12 + headerLen, key };
}

/* ------------------------------------------------------------ manifest */

type Manifest = Record<string, unknown>;

function readManifest(dir: string): Manifest {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, "manifest.json"), "utf8");
  } catch {
    throw new RpcError("the package has no manifest.json: it is not an extension", "bad_archive");
  }
  try {
    // Some manifests start with a BOM or carry comments Chrome tolerates.
    return JSON.parse(raw.replace(/^\uFEFF/, "").replace(/^\s*\/\/.*$/gm, "")) as Manifest;
  } catch {
    throw new RpcError("the extension's manifest.json is not valid JSON", "bad_archive");
  }
}

/** The folder holding manifest.json: the root, or the one folder a zip wraps it in. */
function manifestRoot(dir: string): string {
  if (fs.existsSync(path.join(dir, "manifest.json"))) return dir;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith(".") && e.name !== "__MACOSX");
  if (entries.length === 1 && entries[0].isDirectory() && fs.existsSync(path.join(dir, entries[0].name, "manifest.json"))) {
    return path.join(dir, entries[0].name);
  }
  throw new RpcError("the package has no manifest.json: it is not an extension", "bad_archive");
}

/** Resolve "__MSG_name__" from _locales: the app's language, else the extension's default. */
function localize(dir: string, m: Manifest, text: unknown, lang?: string): string {
  if (typeof text !== "string") return "";
  const match = text.match(/^__MSG_(.+)__$/);
  if (!match) return text;
  const want = match[1].toLowerCase();
  const locales = [lang, lang?.split("-")[0], typeof m.default_locale === "string" ? m.default_locale : null, "en", "en_US"].filter(
    (x): x is string => !!x,
  );
  for (const loc of locales) {
    try {
      const msgs = JSON.parse(fs.readFileSync(path.join(dir, "_locales", loc.replace("-", "_"), "messages.json"), "utf8").replace(/^\uFEFF/, "")) as Record<
        string,
        { message?: string }
      >;
      const hit = Object.entries(msgs).find(([k]) => k.toLowerCase() === want)?.[1]?.message;
      if (hit) return hit;
    } catch {
      /* next */
    }
  }
  return match[1];
}

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".webp": "image/webp", ".gif": "image/gif" };

/** The icon nearest 48 px (the size lists show), as a data URL. */
function iconOf(dir: string, m: Manifest): string | null {
  const sets = [m.icons, (m.action as Manifest | undefined)?.default_icon, (m.browser_action as Manifest | undefined)?.default_icon];
  for (const set of sets) {
    let file: string | null = null;
    if (typeof set === "string") file = set;
    else if (set && typeof set === "object") {
      const sizes = Object.keys(set as object)
        .map(Number)
        .filter(Number.isFinite)
        .sort((a, b) => Math.abs(a - 48) - Math.abs(b - 48) || b - a);
      if (sizes.length) file = String((set as Record<string, unknown>)[String(sizes[0])]);
    }
    if (!file) continue;
    try {
      const p = path.resolve(dir, file.replace(/^\//, ""));
      if (!p.startsWith(path.resolve(dir) + path.sep)) continue;
      const mime = MIME[path.extname(p).toLowerCase()];
      const data = fs.readFileSync(p);
      if (mime && data.length < 256 * 1024) return `data:${mime};base64,${data.toString("base64")}`;
    } catch {
      /* next set */
    }
  }
  return null;
}

function list(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

export interface Risk {
  code: "proxy" | "privacy" | "native" | "vpn_like" | "all_traffic";
  /** high: can take traffic off the profile's proxy; medium: can open a leak; low: worth knowing. */
  level: "high" | "medium" | "low";
  /** Asked for only when the user allows it (optional_permissions). */
  optional?: boolean;
}

/** What a manifest asks for that can show a site another IP than the proxy's (73). */
export function risksOf(m: Manifest, name = "", description = ""): Risk[] {
  const required = new Set(list(m.permissions));
  const optional = new Set([...list(m.optional_permissions)]);
  const hosts = [...list(m.host_permissions), ...list(m.permissions).filter((p) => p.includes("://") || p === "<all_urls>")];
  const out: Risk[] = [];
  const add = (perm: string, code: Risk["code"], level: Risk["level"]) => {
    if (required.has(perm)) out.push({ code, level });
    else if (optional.has(perm)) out.push({ code, level, optional: true });
  };
  // chrome.proxy / browser.proxy: sends traffic through its own servers or straight out.
  add("proxy", "proxy", "high");
  add("vpnProvider", "proxy", "high");
  // chrome.privacy.network.webRTCIPHandlingPolicy: can let WebRTC show the real address.
  add("privacy", "privacy", "medium");
  // Talks to a program on this computer (desktop VPN clients do).
  add("nativeMessaging", "native", "medium");
  const all = hosts.some((h) => h === "<all_urls>" || /^\*:\/\/\*\//.test(h) || /^https?:\/\/\*\//.test(h));
  if (all && (required.has("webRequest") || required.has("declarativeNetRequest") || required.has("webRequestBlocking"))) {
    out.push({ code: "all_traffic", level: "low" });
  }
  if (!out.some((r) => r.code === "proxy") && /\b(vpn|proxy|proxies|unblock)\b/i.test(`${name} ${description}`)) {
    out.push({ code: "vpn_like", level: "medium" });
  }
  return out;
}

/* ------------------------------------------------------------ identity */

/** A key for a package that came without one: made once, then kept by the app. */
function newKey(): string {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return publicKey.export({ type: "spki", format: "der" }).toString("base64");
}

/** Give the unpacked manifest a fixed identity, and drop what makes a browser refuse it. */
function fixIdentity(dir: string, m: Manifest, engine: Engine, want: { key?: string | null; geckoId?: string | null }) {
  let key: string | null = null;
  let geckoId: string | null = null;
  if (engine === "camouwolf") {
    key = (typeof m.key === "string" && m.key) || want.key || newKey();
    m.key = key;
  } else {
    const bss = ((m.browser_specific_settings ?? m.applications ?? {}) as Manifest) || {};
    const gecko = ((bss.gecko ?? {}) as Manifest) || {};
    geckoId = (typeof gecko.id === "string" && gecko.id) || want.geckoId || `{${randomUUID()}}`;
    gecko.id = geckoId;
    bss.gecko = gecko;
    m.browser_specific_settings = bss;
    delete m.applications;
  }
  // Chromium tries to update an unpacked extension with this; the app does it.
  delete m.update_url;
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(m, null, 2));
  return { key, geckoId, chromeId: key ? chromeIdOf(Buffer.from(key, "base64")) : null };
}

/* ------------------------------------------------------------ packages */

interface PackageInfo {
  /** Absolute folder the browsers load. */
  dir: string;
  name: string;
  version: string;
  description: string;
  icon: string | null;
  manifestVersion: number;
  permissions: string[];
  hostPermissions: string[];
  risks: Risk[];
  key: string | null;
  chromeId: string | null;
  geckoId: string | null;
  homepage: string;
  /** Chromium-only (service worker, no scripts) or Firefox-only manifest bits, for a warning. */
  fitsEngine: boolean;
}

function fits(m: Manifest, engine: Engine): boolean {
  const bg = (m.background ?? {}) as Manifest;
  if (engine === "camoucat") {
    // Firefox runs MV3 backgrounds from scripts, not a service worker alone.
    return !(m.manifest_version === 3 && typeof bg.service_worker === "string" && !Array.isArray(bg.scripts));
  }
  // Chrome 138+ runs only MV3.
  return m.manifest_version === 3;
}

/** Unpack a zip (or the zip inside a .crx) into the entry's folder, with a fixed identity. */
async function install(
  zipFile: string,
  opts: { engine: Engine; entryId: string; key?: string | null; geckoId?: string | null; lang?: string; crxKey?: Buffer | null },
): Promise<PackageInfo> {
  const staging = fs.mkdtempSync(path.join(TMP_DIR, "ext-"));
  try {
    await extractZip(zipFile, staging, new AbortController().signal, () => undefined);
    return place(manifestRoot(staging), opts);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function place(
  root: string,
  opts: { engine: Engine; entryId: string; key?: string | null; geckoId?: string | null; lang?: string; crxKey?: Buffer | null },
): PackageInfo {
  const m = readManifest(root);
  const version = typeof m.version === "string" ? m.version : "0";
  const name = localize(root, m, m.name, opts.lang) || "Extension";
  const description = localize(root, m, m.description, opts.lang);
  const ids = fixIdentity(root, m, opts.engine, { key: opts.crxKey ? opts.crxKey.toString("base64") : opts.key, geckoId: opts.geckoId });
  const entryDir = path.join(EXT_ROOT, safeEntry(opts.entryId));
  fs.mkdirSync(entryDir, { recursive: true });
  let n = 1;
  let dest = path.join(entryDir, `${version.replace(/[^\w.-]/g, "_")}-${n}`);
  while (fs.existsSync(dest)) dest = path.join(entryDir, `${version.replace(/[^\w.-]/g, "_")}-${++n}`);
  fs.cpSync(root, dest, { recursive: true });
  return {
    dir: dest,
    name,
    version,
    description,
    icon: iconOf(dest, m),
    manifestVersion: Number(m.manifest_version) || 2,
    permissions: list(m.permissions).filter((p) => !p.includes("://") && p !== "<all_urls>"),
    hostPermissions: [...list(m.host_permissions), ...list(m.permissions).filter((p) => p.includes("://") || p === "<all_urls>")],
    risks: risksOf(m, name, description),
    homepage: typeof m.homepage_url === "string" ? m.homepage_url : "",
    fitsEngine: fits(m, opts.engine),
    ...ids,
  };
}

function safeEntry(id: unknown): string {
  const s = str(id, "entryId");
  if (!/^[\w-]{6,64}$/.test(s)) throw new RpcError("bad extension id", "bad_request");
  return s;
}

/** Download, check the store's SHA-256, then unpack. */
async function fetchInto(url: string, sha256: string | null, then: (file: string) => Promise<PackageInfo>): Promise<PackageInfo> {
  const tmp = fs.mkdtempSync(path.join(TMP_DIR, "extdl-"));
  try {
    const file = path.join(tmp, "package");
    const got = await downloadToFile(url, file, AbortSignal.timeout(180_000), () => undefined);
    if (sha256 && got.sha256 !== sha256.toLowerCase()) throw new RpcError("the download does not match the store's checksum", "checksum");
    return await then(file);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** A .crx: its key (the store id) is kept; the rest is a zip. */
async function fromCrx(file: string, opts: Parameters<typeof install>[1]): Promise<PackageInfo> {
  const buf = fs.readFileSync(file);
  const crx = parseCrx(buf);
  const zip = `${file}.zip`;
  fs.writeFileSync(zip, buf.subarray(crx.zipOffset));
  try {
    return await install(zip, { ...opts, crxKey: crx.key });
  } finally {
    fs.rmSync(zip, { force: true });
  }
}

/* ------------------------------------------------------------ Chrome Web Store */

interface CwsUpdate {
  id: string;
  version: string | null;
  url: string | null;
  sha256: string | null;
  status: string;
}

/** Ask the store's update service about many ids at once. */
async function cwsCheck(ids: string[]): Promise<CwsUpdate[]> {
  const out: CwsUpdate[] = [];
  for (let i = 0; i < ids.length; i += 20) {
    const part = ids.slice(i, i + 20);
    const q = part.map((id) => `x=${encodeURIComponent(`id=${id}&v=0.0.0.0&uc`)}`).join("&");
    const xml = await getText(`${CWS_UPDATE}?response=updatecheck&acceptformat=crx2,crx3&prodversion=${chromeVersion()}&${q}`);
    for (const id of part) {
      const app = xml.match(new RegExp(`<app appid="${id}"[^>]*>([\\s\\S]*?)</app>`))?.[1] ?? "";
      const attr = (n: string) => app.match(new RegExp(`\\s${n}="([^"]*)"`))?.[1] ?? null;
      const status = attr("status") ?? "noupdate";
      out.push({ id, version: attr("version"), url: attr("codebase")?.replace(/&amp;/g, "&") ?? null, sha256: attr("hash_sha256"), status });
    }
  }
  return out;
}

/* ------------------------------------------------------------ addons.mozilla.org */

interface AmoAddon {
  guid: string;
  slug: string;
  name: string;
  summary: string;
  icon: string | null;
  users: number;
  rating: number | null;
  version: string;
  fileUrl: string;
  sha256: string | null;
  url: string;
  type: string;
}

function amoAddon(r: Record<string, unknown>, lang?: string): AmoAddon {
  const cv = (r.current_version ?? {}) as Record<string, unknown>;
  const file = (cv.file ?? {}) as Record<string, unknown>;
  const hash = typeof file.hash === "string" && file.hash.startsWith("sha256:") ? file.hash.slice(7) : null;
  return {
    guid: String(r.guid ?? ""),
    slug: String(r.slug ?? ""),
    name: amoText(r.name, lang),
    summary: amoText(r.summary, lang),
    icon: typeof r.icon_url === "string" ? r.icon_url : null,
    users: Number(r.average_daily_users ?? 0),
    rating: typeof (r.ratings as Record<string, unknown> | undefined)?.average === "number" ? ((r.ratings as Record<string, number>).average ?? null) : null,
    version: String(cv.version ?? ""),
    fileUrl: String(file.url ?? ""),
    sha256: hash,
    url: typeof r.url === "string" ? r.url : `https://addons.mozilla.org/firefox/addon/${String(r.slug ?? "")}/`,
    type: String(r.type ?? "extension"),
  };
}

async function amoDetail(ref: string, lang?: string): Promise<AmoAddon> {
  const r = (await getJson(`${AMO_API}/addon/${encodeURIComponent(ref)}/?app=firefox${lang ? `&lang=${encodeURIComponent(lang)}` : ""}`)) as Record<string, unknown>;
  return amoAddon(r, lang);
}

/* ------------------------------------------------------------ API */

/** Search addons.mozilla.org (the Chrome Web Store has no public search). */
export async function search(p: { query?: unknown; lang?: unknown; page?: unknown }) {
  const q = str(p.query, "query");
  const lang = typeof p.lang === "string" ? p.lang : undefined;
  const page = Math.max(1, Math.min(50, Number(p.page) || 1));
  const d = (await getJson(
    `${AMO_API}/search/?q=${encodeURIComponent(q)}&app=firefox&type=extension&sort=relevance,users&page_size=20&page=${page}${lang ? `&lang=${encodeURIComponent(lang)}` : ""}`,
  )) as { count?: number; results?: Record<string, unknown>[]; next?: string | null };
  return { count: d.count ?? 0, more: !!d.next, results: (d.results ?? []).map((r) => amoAddon(r, lang)) };
}

/**
 * Get an extension and unpack it. source "cws": ref is a store link or id;
 * "amo": a link, slug, id or guid; "file": path is a .crx, .xpi, .zip or a
 * folder. An update passes the entry's key or geckoId so the identity holds.
 */
export async function add(p: {
  source?: unknown;
  ref?: unknown;
  path?: unknown;
  engine?: unknown;
  entryId?: unknown;
  key?: unknown;
  geckoId?: unknown;
  lang?: unknown;
}) {
  const source = p.source as Source;
  const lang = typeof p.lang === "string" ? p.lang : undefined;
  const base = {
    entryId: safeEntry(p.entryId),
    key: typeof p.key === "string" ? p.key : null,
    geckoId: typeof p.geckoId === "string" ? p.geckoId : null,
    lang,
  };
  fs.mkdirSync(EXT_ROOT, { recursive: true });
  if (source === "cws") {
    const id = cwsId(str(p.ref, "ref"));
    const [u] = await cwsCheck([id]);
    if (!u.url || u.status !== "ok") {
      throw new RpcError("the Chrome Web Store has no such extension, or it does not run on this Chromium version", "not_found");
    }
    const info = await fetchInto(u.url, u.sha256, (f) => fromCrx(f, { ...base, engine: "camouwolf" }));
    return { ...info, engine: "camouwolf", source, storeId: id, storeUrl: `https://chromewebstore.google.com/detail/${id}` };
  }
  if (source === "amo") {
    const a = await amoDetail(amoRef(str(p.ref, "ref")), lang);
    if (a.type !== "extension") throw new RpcError("only extensions can be added, not themes or dictionaries", "bad_request");
    if (!a.fileUrl) throw new RpcError("the add-on has no file to download", "not_found");
    const info = await fetchInto(a.fileUrl, a.sha256, (f) => install(f, { ...base, engine: "camoucat", geckoId: base.geckoId ?? a.guid }));
    return { ...info, engine: "camoucat", source, storeId: a.guid, slug: a.slug, storeUrl: a.url, icon: info.icon ?? null };
  }
  if (source === "file") {
    const file = str(p.path, "path");
    if (!path.isAbsolute(file)) throw new RpcError("path must be absolute", "bad_request");
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      throw new RpcError("the file is gone", "not_found");
    }
    let engine: Engine;
    let info: PackageInfo;
    if (stat.isDirectory()) {
      const root = manifestRoot(file);
      engine = p.engine ? engineOf(p.engine) : guessEngine(readManifest(root));
      const tmp = fs.mkdtempSync(path.join(TMP_DIR, "ext-"));
      try {
        fs.cpSync(root, tmp, { recursive: true, filter: (s) => !/[\\/](\.git|node_modules)$/.test(s) });
        info = place(tmp, { ...base, engine });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    } else {
      const head = Buffer.alloc(4);
      const fd = fs.openSync(file, "r");
      fs.readSync(fd, head, 0, 4, 0);
      fs.closeSync(fd);
      if (head.toString("latin1") === "Cr24") {
        engine = p.engine ? engineOf(p.engine) : "camouwolf";
        const tmp = fs.mkdtempSync(path.join(TMP_DIR, "extf-"));
        try {
          const copy = path.join(tmp, "package.crx");
          fs.copyFileSync(file, copy);
          info = await fromCrx(copy, { ...base, engine });
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      } else if (head.toString("latin1", 0, 2) === "PK") {
        engine = p.engine ? engineOf(p.engine) : /\.xpi$/i.test(file) ? "camoucat" : "camouwolf";
        info = await install(file, { ...base, engine });
      } else {
        throw new RpcError("choose a .crx, .xpi or .zip file, or an unpacked extension folder", "bad_archive");
      }
    }
    return { ...info, engine, source, storeId: engine === "camouwolf" ? info.chromeId : info.geckoId, storeUrl: "" };
  }
  throw new RpcError("source must be cws, amo or file", "bad_request");
}

function guessEngine(m: Manifest): Engine {
  if (m.browser_specific_settings || m.applications) return "camoucat";
  return "camouwolf";
}

/** Latest store versions: [{entryId, source, storeId, version}] -> which have newer ones. */
export async function checkUpdates(p: { items?: unknown }) {
  const items = (Array.isArray(p.items) ? p.items : []) as { entryId: string; source: Source; storeId: string; version: string }[];
  const out: { entryId: string; latest: string | null; newer: boolean; error?: string }[] = [];
  const cws = items.filter((i) => i.source === "cws" && CWS_ID.test(i.storeId ?? ""));
  if (cws.length) {
    try {
      const got = await cwsCheck(cws.map((i) => i.storeId));
      for (const i of cws) {
        const u = got.find((g) => g.id === i.storeId);
        const latest = u?.status === "ok" ? u.version : null;
        out.push({ entryId: i.entryId, latest, newer: !!latest && compareVersions(latest, i.version) > 0 });
      }
    } catch (e) {
      for (const i of cws) out.push({ entryId: i.entryId, latest: null, newer: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  const amo = items.filter((i) => i.source === "amo" && i.storeId);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, amo.length) }, async () => {
      while (next < amo.length) {
        const i = amo[next++];
        try {
          const a = await amoDetail(i.storeId);
          out.push({ entryId: i.entryId, latest: a.version || null, newer: !!a.version && compareVersions(a.version, i.version) > 0 });
        } catch (e) {
          out.push({ entryId: i.entryId, latest: null, newer: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
    }),
  );
  return out;
}

/** Remove an entry's folders except `keep` (absolute). */
export function prune(p: { entryId?: unknown; keep?: unknown }) {
  const dir = path.join(EXT_ROOT, safeEntry(p.entryId));
  const keep = new Set((Array.isArray(p.keep) ? p.keep : []).filter((k): k is string => typeof k === "string").map((k) => path.resolve(k)));
  let removed = 0;
  if (!fs.existsSync(dir)) return { removed };
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (keep.has(path.resolve(full))) continue;
    fs.rmSync(full, { recursive: true, force: true });
    removed++;
  }
  if (!keep.size) fs.rmSync(dir, { recursive: true, force: true });
  return { removed };
}
