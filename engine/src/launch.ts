/**
 * Running profiles: launch a browser with a profile's stored fingerprint and
 * settings, watch it, and let the app drive it (open a link, list tabs, place
 * the window, take a preview, close or kill it).
 *
 * The browser is a Playwright persistent context, so it lives inside this
 * process: if the engine exits, the browsers it started exit with it. The app
 * learns every change through "profile-state" events.
 */
import childProcess, { type ChildProcess, execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { NewBrowser as NewCatBrowser } from "camoucore/camoucat/sync_api.js";
import { NewBrowser as NewWolfBrowser } from "camoucore/camouwolf/sync_api.js";
import { type BrowserContext, chromium, firefox, type Page } from "playwright-core";
import { BROWSERS_DIR, DATA_DIR, TMP_DIR } from "./config.js";
import * as bookmarks from "./bookmarks.js";
import * as relay from "./relay.js";
import * as links from "./links.js";
import * as tunnels from "./tunnels.js";
import * as transfer from "./transfer.js";
import { ensureWolfAddons } from "./browsers.js";
import { ensureModel } from "fpgen-js";
import { properties } from "./fingerprint.js";
import { log, notify, RpcError } from "./rpc.js";

const run = promisify(execFile);

export type EngineId = "camouwolf" | "camoucat";
export type RunState = "starting" | "running" | "closing" | "closed" | "crashed" | "unresponsive";

export interface LaunchParams {
  id?: unknown;
  engine?: unknown;
  /** The installed build's executable (inside the browsers folder). */
  executable?: unknown;
  /** The browser's user data dir; ignored for an ephemeral profile. */
  userDataDir?: unknown;
  /** fingerprint.json of the profile. */
  fingerprintFile?: unknown;
  downloadsDir?: unknown;
  /** Where the periodic preview goes (a .jpg inside the profile folder). */
  screenshotFile?: unknown;
  /** Keep the data in memory (a tmpfs where there is one) and delete it on close. */
  ephemeral?: unknown;
  os?: unknown;
  /** The profile's proxy: {kind, host, port, username?, password?}, or a tunnel {kind: xray|wireguard|amneziawg, config}; the browser reaches it through a local relay. */
  proxy?: unknown;
  /** CA certificates to trust (PEM or base64 DER), e.g. a proxy's that inspects HTTPS. */
  certificates?: unknown;
  /** Hosts that skip the proxy: ["*.example.com", "10.0.0.5"]. */
  bypass?: unknown;
  /** Change the proxy while it runs: {everyMin?, pool?: [proxy...], url?: "provider's change-IP link", drop?: bool}. */
  rotation?: unknown;
  /** Place the identity by its IP (needs the GeoIP database). */
  geoip?: unknown;
  locale?: unknown;
  timezone?: unknown;
  /** {latitude, longitude, accuracy}, or "block". */
  geolocation?: unknown;
  startUrls?: unknown;
  blockWebrtc?: unknown;
  blockImages?: unknown;
  blockWebgl?: unknown;
  /** null: camoucore decides (farbles only an identity off this host's OS). */
  canvasNoise?: unknown;
  /** Launch with this machine's own fingerprint (no identity). */
  passthrough?: unknown;
  headless?: unknown;
  /** Ask where to save each download instead of saving to downloadsDir. */
  askDownload?: unknown;
  /** DNS over HTTPS: a resolver URL (https://.../dns-query), or empty for the system's. */
  doh?: unknown;
  /** Move the mouse and type like a person for automation (camoucore's humanize). */
  humanize?: unknown;
  /** uBlock Origin, the default addon (on unless false). */
  adblock?: unknown;
  /** Unpacked extensions to load. */
  extensions?: unknown;
  /** Extra camoucore config keys (fingerprint overrides). */
  config?: unknown;
  /** The group's shared folder: {name, marks: [{title, url, folder?}]}, or null to take it away. */
  bookmarks?: unknown;
  windowBounds?: unknown;
  /** A JSON file {cookies, bookmarks} to add once (engine switch, import); deleted once added. */
  importFile?: unknown;
  /** Camouwolf: a DevTools port on 127.0.0.1 for Puppeteer and other CDP clients. */
  remoteDebugging?: unknown;
}

interface Session {
  id: string;
  engine: EngineId;
  context: BrowserContext | null;
  state: RunState;
  startedAt: number;
  /** The close was asked for (by the app), not the user closing the window. */
  closing: boolean;
  userDataDir: string;
  ephemeralDir: string | null;
  screenshotFile: string | null;
  timers: NodeJS.Timeout[];
  rotation: Rotation | null;
  /** The tunnel process the relay goes through now, if the hop is one. */
  tunnel: string | null;
  /** Where the relay goes now, as shown (describe). */
  hop: string | null;
  misses: number;
  crashedPages: number;
  /** The browser's main process, and how it ended (null while it runs). */
  child: ChildProcess | null;
  exit: { code: number | null; signal: string | null } | null;
  /** Where outside Playwright clients connect (made on the first ask). */
  server: Promise<string> | null;
  /** The DevTools port (Camouwolf launched with remoteDebugging). */
  cdp: { port: number; path: string } | null;
  traffic: { requests: number; bytes: number; hosts: Map<string, { requests: number; bytes: number }> };
}

const sessions = new Map<string, Session>();
/** Chromium's sandbox: unknown until a launch tries it. Ubuntu 23.10+ blocks
 * the user namespaces it needs unless an AppArmor profile allows them. */
let wolfSandbox: boolean | null = null;
const PREVIEW_EVERY_MS = 60_000;

/* Playwright starts each browser from this process but keeps its exit code to
 * itself, and that code is the one sure sign of a crash on every OS (a window
 * the user closed exits with 0; a crash with a signal or another code). So
 * spawn is watched: a process started while a profile starts, with the
 * profile's folder in its command line, is that profile's browser. The last
 * one wins: a Firefox profile may run a short headless pass first. */
const realSpawn = childProcess.spawn;
childProcess.spawn = function spawn(this: unknown, ...args: unknown[]) {
  const child = (realSpawn as (...a: unknown[]) => ChildProcess).apply(this, args);
  const argv = Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [];
  const s = [...sessions.values()].find((x) => x.state === "starting" && argv.some((a) => a.includes(x.userDataDir)));
  if (s) {
    s.child = child;
    s.exit = null;
    child.once("exit", (code, signal) => {
      if (s.child === child) s.exit = { code, signal };
    });
  }
  return child;
} as typeof childProcess.spawn;

function abnormalExit(e: Session["exit"]): string | null {
  if (!e) return null;
  if (e.signal) return `signal ${e.signal}`;
  if (e.code !== null && e.code !== 0) return `exit code ${e.code}`;
  return null;
}
const HEARTBEAT_MS = 20_000;

/* ------------------------------------------------------------ checks */

function str(v: unknown, name: string): string {
  if (typeof v !== "string" || !v) throw new RpcError(`${name} is required`, "bad_request");
  return v;
}

function within(root: string, value: unknown, name: string): string {
  const v = str(value, name);
  if (!path.isAbsolute(v)) throw new RpcError(`${name} must be an absolute path`, "bad_request");
  const resolved = path.resolve(v);
  const r = path.resolve(root);
  if (resolved !== r && !resolved.startsWith(r + path.sep)) throw new RpcError(`${name} is outside the app's folders`, "bad_request");
  return resolved;
}

function optionalWithin(root: string, value: unknown, name: string): string | null {
  return value === undefined || value === null || value === "" ? null : within(root, value, name);
}

function engineOf(v: unknown): EngineId {
  if (v !== "camouwolf" && v !== "camoucat") throw new RpcError(`unknown engine: ${String(v)}`, "bad_request");
  return v;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : [];
}

function proxyOf(v: unknown): tunnels.Hop | null {
  if (!v || typeof v !== "object") return null;
  const h = tunnels.hopOf(v);
  if (!h) throw new RpcError("the proxy address is not valid", "bad_request");
  return h;
}

/** Whether UDP can leave through the hop: a SOCKS5 proxy may relay it, an Xray tunnel does. */
function carriesUdp(h: tunnels.Hop): boolean {
  return tunnels.isTunnel(h) ? tunnels.carriesUdp(h) : h.kind === "socks5";
}

/** How the app shows a hop: a tunnel by its server, not by the loopback port it listens on. */
function describe(h: tunnels.Hop): string {
  if (!tunnels.isTunnel(h)) return `${h.kind}://${h.host}:${h.port}`;
  const d = links.describe({ text: h.config });
  return `${d.protocol}://${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}`;
}

let tunnelSeq = 0;

/** The hop as a plain upstream: a tunnel is started for the session (and the previous one stopped). */
async function openHop(s: Session, h: tunnels.Hop): Promise<relay.Upstream> {
  if (!tunnels.isTunnel(h)) {
    if (s.tunnel) tunnels.stop(s.tunnel);
    s.tunnel = null;
    s.hop = describe(h);
    return h;
  }
  const tid = `${s.id}:${++tunnelSeq}`;
  const t = await tunnels.start(tid, h);
  if (s.tunnel) tunnels.stop(s.tunnel);
  s.tunnel = tid;
  s.hop = describe(h);
  return t.upstream;
}

const PEM = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;

/** CA certificates the profile trusts, PEM or base64 DER, as the base64 DER both browsers read. */
function certificatesOf(v: unknown): string[] {
  const out: string[] = [];
  for (const text of strings(v).slice(0, 50)) {
    const pems = [...text.matchAll(PEM)].map((m) => m[1]);
    for (const body of pems.length ? pems : [text]) {
      const b64 = body.replace(/\s+/g, "");
      const der = Buffer.from(b64, "base64");
      // A DER certificate is an ASN.1 SEQUENCE: anything else is not one.
      if (!/^[A-Za-z0-9+/]+=*$/.test(b64) || der.length < 64 || der[0] !== 0x30) {
        throw new RpcError("a CA certificate is not a PEM or base64 DER certificate", "bad_request");
      }
      out.push(b64);
    }
  }
  return out;
}

interface Rotation {
  everyMs: number;
  pool: tunnels.Hop[];
  url: string | null;
  drop: boolean;
  next: number;
}

function rotationOf(v: unknown, first: tunnels.Hop | null): Rotation | null {
  if (!v || typeof v !== "object" || !first) return null;
  const o = v as Record<string, unknown>;
  const pool = Array.isArray(o.pool) ? o.pool.map(tunnels.hopOf).filter((x): x is tunnels.Hop => !!x) : [];
  const url = typeof o.url === "string" && /^https?:\/\//i.test(o.url.trim()) ? o.url.trim() : null;
  const everyMin = typeof o.everyMin === "number" && o.everyMin > 0 ? Math.max(1, Math.min(24 * 60, o.everyMin)) : 0;
  if (!pool.length && !url) return null;
  return { everyMs: everyMin * 60_000, pool, url, drop: o.drop !== false, next: 1 };
}

function bypassOf(v: unknown): string | undefined {
  const list = strings(v)
    .map((h) => h.trim().toLowerCase())
    .filter((h) => /^[*a-z0-9.:\-[\]]+$/.test(h))
    .slice(0, 500);
  return list.length ? list.join(",") : undefined;
}

/** A URL a start page or "open link" may take: web pages and about:/file: views. */
export function safeUrl(u: string): string {
  const s = u.trim();
  if (/^(https?|file|about|chrome|chrome-extension|data):/i.test(s)) {
    if (/^(javascript|data):/i.test(s)) throw new RpcError(`refusing to open ${s.slice(0, 20)}…`, "bad_request");
    return s;
  }
  // "example.com" -> https://example.com
  if (/^[\w.-]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(s)) return `https://${s}`;
  throw new RpcError(`not a web address: ${s.slice(0, 60)}`, "bad_request");
}

/* ------------------------------------------------------------ helpers */

function emit(s: Session, state: RunState, extra: Record<string, unknown> = {}) {
  s.state = state;
  notify({ type: "profile-state", id: s.id, engine: s.engine, state, startedAt: s.startedAt, at: Date.now(), ...extra });
}

/** Where an ephemeral profile lives: RAM (/dev/shm) on Linux, else the temp folder. */
function ephemeralRoot(): string {
  if (process.platform === "linux" && fs.existsSync("/dev/shm")) {
    const dir = path.join("/dev/shm", `camou-manager-${os.userInfo().uid}`);
    if (privateDir(dir)) return dir;
    log("warn", `${dir} is not this user's own; using the data folder for throwaway profiles`);
  }
  const dir = path.join(TMP_DIR, "ephemeral");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Makes `dir` (in a folder every user can write to) or checks the one there:
 * a real folder, not a link, owned by this user, closed to others. Someone
 * else could have made it first to read or swap what goes in it.
 */
export function privateDir(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
  }
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.()) return false;
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

function removeQuietly(dir: string | null) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    log("warn", `could not remove ${dir}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function prefsFor(engine: EngineId, p: LaunchParams, downloadsDir: string | null): Record<string, unknown> {
  const blockGeo = p.geolocation === "block";
  if (engine === "camouwolf") {
    const prefs: Record<string, unknown> = {
      // A profile manager's browser should not nag to save passwords it cannot sync anyway.
      "credentials_enable_service": false,
      "profile.password_manager_enabled": false,
    };
    if (downloadsDir) {
      prefs["download.default_directory"] = downloadsDir;
      prefs["savefile.default_directory"] = downloadsDir;
    }
    prefs["download.prompt_for_download"] = p.askDownload === true;
    if (blockGeo) prefs["profile.default_content_setting_values.geolocation"] = 2;
    return prefs;
  }
  const prefs: Record<string, unknown> = {
    "signon.rememberSignons": false,
    "browser.download.useDownloadDir": p.askDownload !== true,
    "browser.download.always_ask_before_handling_new_types": p.askDownload === true,
  };
  if (downloadsDir) {
    prefs["browser.download.dir"] = downloadsDir;
    prefs["browser.download.folderList"] = 2;
  }
  if (blockGeo) prefs["geo.enabled"] = false;
  const doh = dohOf(p.doh);
  // 3: DoH only; 5: off (the system resolver, or the proxy's).
  prefs["network.trr.mode"] = doh ? 3 : 5;
  if (doh) {
    prefs["network.trr.uri"] = doh;
    prefs["network.trr.custom_uri"] = doh;
  }
  return prefs;
}

/** A DoH resolver the profile may use: an https URL. */
function dohOf(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const url = v.trim();
  if (!/^https:\/\/[^\s/]+\/\S*$/.test(url)) throw new RpcError("the DNS over HTTPS address must be an https:// URL", "bad_request");
  return url;
}

/** Chromium keeps DoH in "Local State" (machine-wide prefs), not the profile's Preferences. */
function writeChromiumLocalState(userDataDir: string, doh: string | null) {
  const file = path.join(userDataDir, "Local State");
  let state: Record<string, any> = {};
  try {
    state = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* new profile */
  }
  state.dns_over_https = doh ? { mode: "secure", templates: doh } : { mode: "off", templates: "" };
  fs.writeFileSync(file, JSON.stringify(state));
}

/** A browser closed from here (Playwright) still leaves "Crashed" in its
 * profile, and Chromium then offers to restore the pages on the next start.
 * The last run ended as the app saw it (a real crash is caught when it
 * happens), so the profile starts as if it had closed cleanly. */
export function markCleanExit(userDataDir: string) {
  const file = path.join(userDataDir, "Default", "Preferences");
  try {
    const prefs = JSON.parse(fs.readFileSync(file, "utf8")) as { profile?: Record<string, unknown> };
    if (prefs.profile?.exit_type === "Normal" && prefs.profile?.exited_cleanly === true) return;
    prefs.profile = { ...(prefs.profile ?? {}), exit_type: "Normal", exited_cleanly: true };
    fs.writeFileSync(file, JSON.stringify(prefs));
  } catch {
    /* a new profile has no Preferences yet */
  }
}

function managedOf(v: unknown): bookmarks.Managed | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const name = typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, 200) : "Group";
  return { name, marks: bookmarks.marksOf(o.marks) };
}

/** Runs Firefox once, hidden, until it has made places.sqlite. */
async function createPlaces(opts: Record<string, unknown>, userDataDir: string) {
  const ctx = await NewCatBrowser(firefox, { ...(opts as object), headless: true, persistent_context: true });
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto("about:blank").catch(() => undefined);
    for (let i = 0; i < 40 && !bookmarks.hasPlaces(userDataDir); i++) await new Promise((r) => setTimeout(r, 250));
  } finally {
    await ctx.close().catch(() => undefined);
    await waitGone(userDataDir, 10_000);
    // Otherwise the real launch offers to restore this run's blank tab.
    for (const f of ["sessionstore.jsonlz4", "sessionstore-backups", "sessionCheckpoints.json"]) {
      fs.rmSync(path.join(userDataDir, f), { recursive: true, force: true });
    }
  }
}

function geolocationConfig(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== "object") return null;
  const g = v as Record<string, unknown>;
  const lat = Number(g.latitude);
  const lon = Number(g.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    throw new RpcError("the location is not valid", "bad_request");
  }
  const acc = Number(g.accuracy);
  return { "geolocation:latitude": lat, "geolocation:longitude": lon, "geolocation:accuracy": Number.isFinite(acc) && acc > 0 ? acc : 100 };
}

/** The page a person is looking at: the last one, which is the newest tab. */
function activePage(ctx: BrowserContext): Page | null {
  const pages = ctx.pages().filter((pg) => !pg.isClosed());
  return pages.length ? pages[pages.length - 1] : null;
}

async function preview(s: Session): Promise<boolean> {
  if (!s.context || !s.screenshotFile) return false;
  const page = activePage(s.context);
  // A blank tab would replace a useful picture with a white one.
  if (!page || page.url() === "about:blank") return false;
  try {
    const buf = await page.screenshot({ type: "jpeg", quality: 60, timeout: 5000, animations: "allow", caret: "initial" });
    const tmp = `${s.screenshotFile}.tmp`;
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, s.screenshotFile);
    notify({ type: "profile-preview", id: s.id });
    return true;
  } catch {
    return false;
  }
}

/** Ask the first page for a trivial answer; a browser that cannot give one is hung. */
async function heartbeat(s: Session) {
  if (!s.context || s.state === "closing") return;
  const page = activePage(s.context);
  if (!page) return;
  const ok = await Promise.race([
    page.evaluate(() => 1).then(() => true, () => true), // a navigating page throws, which is not a hang
    new Promise<boolean>((r) => setTimeout(() => r(false), 10_000)),
  ]);
  if (ok) {
    s.misses = 0;
    if (s.state === "unresponsive") emit(s, "running");
  } else if (++s.misses >= 2 && s.state === "running") {
    emit(s, "unresponsive");
  }
}

/** PIDs of the browser processes using `dir` as their profile. */
async function pidsUsing(dir: string): Promise<number[]> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await run("powershell.exe", [
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
      ], { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      const list = JSON.parse(stdout) as { ProcessId: number; CommandLine: string | null }[];
      return list.filter((p) => p.CommandLine?.includes(dir)).map((p) => p.ProcessId);
    }
    const { stdout } = await run("ps", ["-axo", "pid=,args="], { maxBuffer: 64 * 1024 * 1024 });
    return stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.includes(dir))
      .map((l) => Number(l.split(/\s+/, 1)[0]))
      .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
  } catch {
    return [];
  }
}

/** Chromium marks its profile "Crashed" at start and "Normal" on a clean
 * exit, so a browser that died (killed, out of memory) leaves "Crashed". */
function exitedUncleanly(s: Session): boolean {
  if (s.engine !== "camouwolf") return false;
  try {
    const prefs = JSON.parse(fs.readFileSync(path.join(s.userDataDir, "Default", "Preferences"), "utf8")) as { profile?: { exit_type?: string } };
    return prefs.profile?.exit_type === "Crashed";
  } catch {
    return false;
  }
}

/** Wait (up to `ms`) until no process has the profile folder open: the main
 * browser exits first, its helpers a moment later, still writing. */
async function waitGone(dir: string, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!(await pidsUsing(dir)).length) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  log("warn", `browser helpers still use ${dir} after ${ms / 1000} s`);
}

function finish(s: Session, state: "closed" | "crashed", reason?: string) {
  if (!sessions.has(s.id)) return;
  for (const t of s.timers) clearInterval(t);
  sessions.delete(s.id);
  const runSeconds = Math.round((Date.now() - s.startedAt) / 1000);
  const relayed = relay.stats(s.id);
  void relay.stop(s.id);
  if (s.tunnel) tunnels.stop(s.tunnel);
  // The relay sees every byte (websockets too); the page events only finished requests.
  const traffic = { requests: s.traffic.requests, bytes: relayed ? relayed.up + relayed.down : s.traffic.bytes };
  // The app encrypts or clears the folder on "closed": only once nothing writes to it.
  void waitGone(s.userDataDir).then(() => {
    removeQuietly(s.ephemeralDir);
    emit(s, state, { runSeconds, traffic, ...(reason ? { reason } : {}) });
  });
}

/* ------------------------------------------------------------ API */

export async function launch(p: LaunchParams) {
  const id = str(p.id, "id");
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new RpcError("bad profile id", "bad_request");
  if (sessions.has(id)) throw new RpcError("the profile is already open", "running");
  const engine = engineOf(p.engine);
  const executable = within(BROWSERS_DIR, p.executable, "executable");
  if (!fs.existsSync(executable)) throw new RpcError("the browser build is missing; install it again on the Browsers page", "no_build");
  const passthrough = p.passthrough === true;
  const fingerprintFile = passthrough ? null : within(DATA_DIR, p.fingerprintFile, "fingerprintFile");
  if (fingerprintFile && !fs.existsSync(fingerprintFile)) throw new RpcError("the profile has no fingerprint; draw a new one", "fingerprint");
  const downloadsDir = optionalWithin(DATA_DIR, p.downloadsDir, "downloadsDir");
  const screenshotFile = optionalWithin(DATA_DIR, p.screenshotFile, "screenshotFile");
  const ephemeral = p.ephemeral === true;
  const remoteDebugging = p.remoteDebugging === true;
  if (remoteDebugging && engine !== "camouwolf") throw new RpcError("only Camouwolf opens a DevTools port; connect to Camoucat with Playwright", "bad_request");

  // Everything that can refuse the parameters runs before anything is created.
  const config: Record<string, unknown> = {};
  if (p.config && typeof p.config === "object") {
    // Overrides the build does not read are dropped (Camouwolf refuses them).
    const known = new Map(properties({ engine, executable }).map((x) => [x.property, x.type]));
    for (const [k, v] of Object.entries(p.config as Record<string, unknown>)) {
      if (v === null || v === undefined || v === "") continue;
      if (known.size && !known.has(k)) {
        log("warn", `${engine} build does not read ${k}; skipped`);
        continue;
      }
      config[k] = v;
    }
  }
  if (typeof p.timezone === "string" && p.timezone) config.timezone = p.timezone;
  const geo = p.geolocation === "block" ? null : geolocationConfig(p.geolocation);
  if (geo) Object.assign(config, geo);
  const doh = dohOf(p.doh);
  const proxy = proxyOf(p.proxy);
  const certificates = certificatesOf(p.certificates);
  const addons = strings(p.extensions).map((e) => within(DATA_DIR, e, "extension"));
  const record = passthrough ? null : (JSON.parse(fs.readFileSync(fingerprintFile as string, "utf8")) as Record<string, unknown>);
  const locale = strings(Array.isArray(p.locale) ? p.locale : typeof p.locale === "string" ? p.locale.split(",") : []);
  const managed = managedOf(p.bookmarks);
  const importFile = optionalWithin(DATA_DIR, p.importFile, "importFile");
  let imported: Record<string, unknown> | null = null;
  if (importFile && fs.existsSync(importFile)) {
    try {
      imported = JSON.parse(fs.readFileSync(importFile, "utf8")) as Record<string, unknown>;
    } catch (e) {
      log("warn", `the import file is unreadable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const importCookies = imported ? transfer.cookiesOf(imported.cookies) : [];
  const importMarks = imported ? bookmarks.marksOf(imported.bookmarks) : [];
  const prefs = prefsFor(engine, p, downloadsDir);
  if (managed?.marks.length || importMarks.some((m) => m.root === "bar")) {
    // Show the bar the group's folder (or imported bookmarks) sit on.
    if (engine === "camouwolf") prefs["bookmark_bar.show_on_all_tabs"] = true;
    else prefs["browser.toolbars.bookmarks.visibility"] = "always";
  }

  const ephemeralDir = ephemeral ? fs.mkdtempSync(path.join(ephemeralRoot(), `${id.slice(0, 8)}-`)) : null;
  const userDataDir = ephemeralDir ?? within(DATA_DIR, p.userDataDir, "userDataDir");
  fs.mkdirSync(userDataDir, { recursive: true });
  if (downloadsDir) fs.mkdirSync(downloadsDir, { recursive: true });

  const opts: Record<string, unknown> = {
    persistent_context: true,
    user_data_dir: userDataDir,
    executable_path: executable,
    headless: p.headless === true,
    // Filled in below with the local relay.
    proxy: undefined,
    block_images: p.blockImages === true,
    block_webrtc: p.blockWebrtc === true,
    block_webgl: p.blockWebgl === true,
    addons,
    exclude_addons: p.adblock === false ? ["UBO"] : [],
    telemetry: !["CAMOUWOLF_TELEMETRY", "CAMOUCAT_TELEMETRY"].some((k) => ["0", "false", "off"].includes((process.env[k] ?? "").toLowerCase())),
  };
  if (record === null) {
    opts.passthrough = true;
  } else {
    // A real-device preset (Camoucat) goes in as fingerprint_preset.
    if (record.$preset) opts.fingerprint_preset = record.$preset;
    else opts.fingerprint = record;
    if (typeof p.os === "string" && p.os) opts.os = p.os;
    if (p.geoip === true) opts.geoip = true;
    if (locale.length) opts.locale = locale.length === 1 ? locale[0] : locale;
    if (Object.keys(config).length) opts.config = config;
    if (typeof p.canvasNoise === "boolean") opts.canvas_noise = p.canvasNoise;
  }
  if (remoteDebugging) {
    // Port 0: Chromium picks a free one and writes it to DevToolsActivePort.
    opts.args = ["--remote-debugging-port=0"];
    fs.rmSync(path.join(userDataDir, "DevToolsActivePort"), { force: true });
  }
  if (engine === "camouwolf") opts.chromium_prefs = prefs;
  else opts.firefox_user_prefs = prefs;
  if (p.humanize === true) opts.humanize = true;

  const s: Session = {
    id,
    engine,
    context: null,
    state: "starting",
    startedAt: Date.now(),
    closing: false,
    userDataDir,
    ephemeralDir,
    screenshotFile,
    timers: [],
    rotation: null,
    tunnel: null,
    hop: null,
    misses: 0,
    crashedPages: 0,
    child: null,
    exit: null,
    server: null,
    cdp: null,
    traffic: { requests: 0, bytes: 0, hosts: new Map() },
  };
  sessions.set(id, s);
  emit(s, "starting");

  const imports = { cookies: 0, bookmarks: 0, cookiesFailed: 0 };
  if (proxy) {
    try {
      const rotation = rotationOf(p.rotation, proxy);
      const bypass = bypassOf(p.bypass);
      const first = await openHop(s, proxy);
      // The browser goes through the relay, which counts the traffic and lets the
      // exit change. It speaks SOCKS5 to it when UDP (WebRTC, HTTP/3) can
      // leave, and HTTP otherwise, where the browser itself knows UDP is gone.
      const udp = carriesUdp(proxy) || !!rotation?.pool.some(carriesUdp);
      // Camoucat 159 offers a SOCKS5 proxy no login method, so its relay port
      // takes SOCKS5 without one (loopback only; HTTP there still needs the
      // password), and it reads UDP answers only from addresses.
      const cat = engine === "camoucat";
      const r = await relay.start(id, first, { socksNoAuth: cat, udpNamesAsIp: cat });
      if (!udp) opts.proxy = { server: r.server, username: r.username, password: r.password, bypass };
      else if (engine === "camouwolf") opts.proxy = { server: r.socksServer, username: r.username, password: r.password, bypass };
      else opts.proxy = { server: r.socksServer, bypass };
      s.rotation = rotation;
    } catch (e) {
      sessions.delete(id);
      void relay.stop(id);
      if (s.tunnel) tunnels.stop(s.tunnel);
      const message = e instanceof Error ? e.message : String(e);
      emit(s, "closed", { error: message });
      throw new RpcError(`the proxy could not start: ${message}`, "proxy");
    }
  }
  if (certificates.length) opts.config = { ...((opts.config as object) ?? {}), certificates };
  let context: BrowserContext;
  try {
    if (engine === "camoucat" && (managed?.marks.length || importMarks.length) && !bookmarks.hasPlaces(userDataDir)) {
      // A new Firefox profile has no bookmarks database until it first runs.
      await createPlaces(opts, userDataDir).catch((e) => log("warn", `could not prepare the bookmarks database: ${e instanceof Error ? e.message : String(e)}`));
    }
    try {
      imports.bookmarks = bookmarks.add(engine, userDataDir, importMarks);
    } catch (e) {
      log("warn", `could not add the imported bookmarks: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      bookmarks.syncManaged(engine, userDataDir, managed);
    } catch (e) {
      log("warn", `could not write the group's bookmarks: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (engine === "camouwolf") {
      writeChromiumLocalState(userDataDir, doh);
      markCleanExit(userDataDir);
      if (p.adblock !== false) await ensureWolfAddons();
      // Camouwolf reads the fingerprint model when it starts. A profile made
      // on another device (sync, a team) is opened before any was drawn here.
      await ensureModel();
      const sandbox = wolfSandbox !== false;
      try {
        context = await NewWolfBrowser(chromium, { ...(opts as object), persistent_context: true, chromiumSandbox: sandbox });
        if (sandbox) wolfSandbox = true;
      } catch (e) {
        // This launch tried the sandbox and the system refused it (launches
        // that ran at the same time each find out on their own).
        if (!sandbox || !/no usable sandbox|sandboxing failed/i.test(e instanceof Error ? e.message : String(e))) throw e;
        if (wolfSandbox !== false) log("warn", "Chromium's sandbox is not available on this system (user namespaces are blocked); browsers run without it");
        wolfSandbox = false;
        context = await NewWolfBrowser(chromium, { ...(opts as object), persistent_context: true, chromiumSandbox: false });
      }
    } else {
      context = await NewCatBrowser(firefox, { ...(opts as object), persistent_context: true });
    }
  } catch (e) {
    sessions.delete(id);
    void relay.stop(id);
    if (s.tunnel) tunnels.stop(s.tunnel);
    removeQuietly(ephemeralDir);
    const message = e instanceof Error ? e.message : String(e);
    emit(s, "closed", { error: message });
    throw new RpcError(`the browser did not start: ${message}`, (e as { name?: string })?.name === "InvalidIP" ? "proxy" : "launch");
  }
  s.context = context;

  context.on("close", () => {
    void (async () => {
      // The pipe to the browser closes a moment before its process is reaped.
      for (let i = 0; i < 30 && s.child && !s.exit; i++) await new Promise((r) => setTimeout(r, 100));
      const why = s.closing ? null : (abnormalExit(s.exit) ?? (s.crashedPages > 0 || exitedUncleanly(s) ? "page crashed" : null));
      finish(s, why ? "crashed" : "closed", why ?? undefined);
    })();
  });
  const watch = (page: Page) => {
    page.on("crash", () => {
      s.crashedPages++;
      notify({ type: "profile-page-crash", id, url: page.url() });
    });
  };
  context.pages().forEach(watch);
  context.on("page", watch);
  context.on("requestfinished", (req) => {
    void req.sizes().then(
      (sz) => {
        const bytes = Math.max(0, sz.responseBodySize) + Math.max(0, sz.responseHeadersSize) + Math.max(0, sz.requestBodySize) + Math.max(0, sz.requestHeadersSize);
        // Only the network: extension and data: resources move no bytes over it.
        let host = "";
        try {
          const u = new URL(req.url());
          if (u.protocol !== "http:" && u.protocol !== "https:") return;
          host = u.hostname;
        } catch {
          return;
        }
        s.traffic.requests++;
        s.traffic.bytes += bytes;
        const h = s.traffic.hosts.get(host) ?? { requests: 0, bytes: 0 };
        h.requests++;
        h.bytes += bytes;
        if (s.traffic.hosts.size < 2000 || s.traffic.hosts.has(host)) s.traffic.hosts.set(host, h);
      },
      () => undefined,
    );
  });

  // Downloads go where the profile's preferences say, not into Playwright's
  // temporary folder (which it empties when the browser closes).
  if (engine === "camouwolf") {
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      const cdp = await context.newCDPSession(page);
      await cdp.send("Browser.setDownloadBehavior", { behavior: "default" });
      await cdp.detach();
    } catch (e) {
      log("warn", `download behaviour: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (importCookies.length) Object.assign(imports, await addCookies(context, engine, importCookies));
  if (imported && importFile) fs.rmSync(importFile, { force: true });
  await openStartPages(context, strings(p.startUrls));
  if (p.windowBounds && engine === "camouwolf") await placeWindow(context, p.windowBounds).catch(() => undefined);

  if (remoteDebugging) s.cdp = await devToolsPort(userDataDir);
  s.timers.push(setInterval(() => void heartbeat(s), HEARTBEAT_MS));
  if (s.rotation?.everyMs) s.timers.push(setInterval(() => void rotate({ id }).catch(() => undefined), s.rotation.everyMs));
  if (screenshotFile) {
    s.timers.push(setInterval(() => void preview(s), PREVIEW_EVERY_MS));
    setTimeout(() => void preview(s), 8000);
  }
  emit(s, "running");
  return { id, state: s.state, startedAt: s.startedAt, userDataDir, imported: imports };
}

/** Adds cookies in batches; a batch the browser refuses is retried one by one. */
export async function addCookies(context: BrowserContext, engine: EngineId, list: transfer.Cookie[]) {
  const shaped = list.map((c) => {
    // Chromium refuses SameSite=None without Secure.
    const sameSite = c.sameSite === "None" && !c.secure && engine === "camouwolf" ? ("Lax" as const) : c.sameSite;
    const base = { name: c.name, value: c.value, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite };
    // A domain without a leading dot is host-only: give it as a URL so it stays so.
    if (c.domain.startsWith(".")) return { ...base, domain: c.domain, path: c.path };
    return { ...base, url: `${c.secure ? "https" : "http"}://${c.domain}${c.path.startsWith("/") ? c.path : "/"}` };
  });
  let cookies = 0;
  let cookiesFailed = 0;
  for (let i = 0; i < shaped.length; i += 200) {
    const batch = shaped.slice(i, i + 200);
    try {
      await context.addCookies(batch);
      cookies += batch.length;
    } catch {
      for (const c of batch) {
        try {
          await context.addCookies([c]);
          cookies++;
        } catch {
          cookiesFailed++;
        }
      }
    }
  }
  if (cookiesFailed) log("warn", `${cookiesFailed} imported cookies were refused by the browser`);
  return { cookies, cookiesFailed };
}

async function openStartPages(context: BrowserContext, urls: string[]) {
  const list = urls.map((u) => {
    try {
      return safeUrl(u);
    } catch {
      return null;
    }
  }).filter((u): u is string => u !== null);
  if (!list.length) return;
  const first = context.pages().find((pg) => pg.url() === "about:blank") ?? (await context.newPage());
  await Promise.all(
    list.map(async (url, i) => {
      const page = i === 0 ? first : await context.newPage();
      await page.goto(url, { waitUntil: "commit", timeout: 30_000 }).catch(() => undefined);
    }),
  );
}

/** A running profile's browser, or null when it is closed (or still starting). */
export function liveSession(id: unknown): { engine: EngineId; context: BrowserContext } | null {
  const s = typeof id === "string" ? sessions.get(id) : undefined;
  return s?.context && s.state !== "closing" && s.state !== "closed" ? { engine: s.engine, context: s.context } : null;
}

/** Whether anything of the profile is up: its data folder is then in use. */
export function inUse(id: unknown): boolean {
  return typeof id === "string" && sessions.has(id);
}

function session(id: unknown): Session & { context: BrowserContext } {
  const s = typeof id === "string" ? sessions.get(id) : undefined;
  if (!s || !s.context) throw new RpcError("the profile is not running", "not_running");
  return s as Session & { context: BrowserContext };
}

export async function close(p: { id?: unknown; timeoutMs?: unknown }) {
  const s = session(p.id);
  s.closing = true;
  emit(s, "closing");
  await preview(s);
  const timeout = typeof p.timeoutMs === "number" ? p.timeoutMs : 15_000;
  const closed = await Promise.race([
    s.context.close().then(() => true, () => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), timeout)),
  ]);
  if (!closed) await kill({ id: p.id });
  return { closed: true };
}

/** Force a hung browser down: kill its processes, then forget the session. */
export async function kill(p: { id?: unknown }) {
  const s = typeof p.id === "string" ? sessions.get(p.id) : undefined;
  if (!s) throw new RpcError("the profile is not running", "not_running");
  s.closing = true;
  const pids = await pidsUsing(s.userDataDir);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  // The context's close event may never come from a killed browser.
  setTimeout(() => finish(s, "closed", "killed"), 1500);
  return { killed: pids.length };
}

export async function closeAll() {
  await Promise.all([...sessions.keys()].map((id) => close({ id }).catch(() => undefined)));
  return { closed: true };
}

export function list() {
  return [...sessions.values()].map((s) => ({ id: s.id, engine: s.engine, state: s.state, startedAt: s.startedAt, pages: s.context?.pages().length ?? 0 }));
}

export async function openUrl(p: { id?: unknown; url?: unknown }) {
  const s = session(p.id);
  const url = safeUrl(str(p.url, "url"));
  const page = await s.context.newPage();
  await page.goto(url, { waitUntil: "commit", timeout: 30_000 }).catch(() => undefined);
  await page.bringToFront().catch(() => undefined);
  return { opened: true };
}

export async function tabs(p: { id?: unknown }) {
  const s = session(p.id);
  const pages = s.context.pages();
  return Promise.all(
    pages.map(async (pg, index) => ({
      index,
      url: pg.url(),
      title: await Promise.race([pg.title().catch(() => ""), new Promise<string>((r) => setTimeout(() => r(""), 1500))]),
    })),
  );
}

export async function tabAction(p: { id?: unknown; index?: unknown; action?: unknown }) {
  const s = session(p.id);
  const page = s.context.pages()[Number(p.index)];
  if (!page) throw new RpcError("that tab is gone", "not_found");
  if (p.action === "close") await page.close();
  else if (p.action === "reload") await page.reload({ waitUntil: "commit" }).catch(() => undefined);
  else await page.bringToFront();
  return { ok: true };
}

export async function screenshot(p: { id?: unknown }) {
  const s = session(p.id);
  return { saved: await preview(s) };
}

/** Move and size the window (Chromium only: Firefox's driver has no window API). */
async function placeWindow(context: BrowserContext, bounds: unknown) {
  const b = bounds as Record<string, unknown>;
  const rect = { left: Math.round(Number(b.x)), top: Math.round(Number(b.y)), width: Math.round(Number(b.width)), height: Math.round(Number(b.height)) };
  if (Object.values(rect).some((n) => !Number.isFinite(n)) || rect.width < 200 || rect.height < 150) throw new RpcError("bad window bounds", "bad_request");
  const page = activePage(context) ?? (await context.newPage());
  const cdp = await context.newCDPSession(page);
  try {
    const { windowId } = (await cdp.send("Browser.getWindowForTarget")) as { windowId: number };
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: rect });
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

export async function setWindow(p: { id?: unknown; bounds?: unknown }) {
  const s = session(p.id);
  if (s.engine !== "camouwolf") throw new RpcError("Camoucat windows cannot be placed from the app", "unsupported");
  await placeWindow(s.context, p.bounds);
  return { ok: true };
}

/** Requests and bytes of a running profile, with the busiest hosts. */
export function traffic(p: { id?: unknown; top?: unknown }) {
  const s = session(p.id);
  const top = typeof p.top === "number" ? Math.min(100, Math.max(1, p.top)) : 15;
  const hosts = [...s.traffic.hosts.entries()]
    .map(([host, v]) => ({ host, ...v }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, top);
  const r = relay.stats(s.id);
  return {
    requests: s.traffic.requests,
    bytes: r ? r.up + r.down : s.traffic.bytes,
    up: r?.up ?? null,
    down: r?.down ?? null,
    proxy: r ? { upstream: s.hop ?? r.upstream, failures: r.failures, lastError: r.lastError, open: r.open, rotates: !!s.rotation } : null,
    since: s.startedAt,
    hosts,
  };
}

/** Changes the exit now: the next proxy of the pool, and/or the provider's change-IP link. */
export async function rotate(p: { id?: unknown }) {
  const s = session(p.id);
  const rot = s.rotation;
  if (!rot) throw new RpcError("this profile has no proxy rotation", "unsupported");
  let changedTo: string | null = null;
  if (rot.pool.length) {
    const h = rot.pool[rot.next % rot.pool.length];
    rot.next++;
    const u = await openHop(s, h);
    // A tunnel's process changed, so the connections through the old one are gone anyway.
    relay.setUpstream(s.id, u, rot.drop || tunnels.isTunnel(h));
    changedTo = describe(h);
  }
  let link: { status: number } | null = null;
  if (rot.url) {
    // The provider's own link, called from this machine as its dashboard would be.
    const res = await fetch(rot.url, { signal: AbortSignal.timeout(20_000) }).catch((e: Error) => {
      throw new RpcError(`the change-IP link failed: ${e.message}`, "network");
    });
    link = { status: res.status };
    await res.body?.cancel();
    if (!res.ok) throw new RpcError(`the change-IP link answered ${res.status}`, "network");
    // Open connections still use the old exit until they close.
    if (rot.drop && !rot.pool.length) relay.dropConnections(s.id);
  }
  notify({ type: "profile-rotated", id: s.id, proxy: changedTo, link });
  return { proxy: changedTo, link };
}


/* ------------------------------------------------------------ outside clients */

const require_ = createRequire(import.meta.url);
/** Playwright's version: a client connecting over its protocol must have the same major.minor. */
export const PLAYWRIGHT_VERSION: string = (require_("playwright-core/package.json") as { version: string }).version;

/** The port Chromium chose for --remote-debugging-port=0, from the file it writes. */
async function devToolsPort(dir: string): Promise<{ port: number; path: string } | null> {
  const file = path.join(dir, "DevToolsActivePort");
  for (let i = 0; i < 50; i++) {
    try {
      const [port, p] = fs.readFileSync(file, "utf8").split("\n");
      if (Number(port) > 0 && p?.startsWith("/devtools/browser/")) return { port: Number(port), path: p.trim() };
    } catch {
      /* not written yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  log("warn", "the browser did not open its DevTools port");
  return null;
}

/* Playwright lists each browser it serves in a folder of its cache, with the
 * launch options, and that includes the profile's whole fingerprint; for a
 * persistent profile it never takes the entry away. The app needs no list:
 * its entries go as soon as they are written, and at startup. */
const REGISTRY_TITLE = "camou-manager:";
function registryDir(): string {
  const home = os.homedir();
  const cache =
    process.platform === "darwin"
      ? path.join(home, "Library", "Caches")
      : process.platform === "win32"
        ? (process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"))
        : (process.env.XDG_CACHE_HOME ?? path.join(home, ".cache"));
  return path.join(cache, "ms-playwright", "b");
}

export function forgetServed(): number {
  let removed = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(registryDir());
  } catch {
    return 0;
  }
  for (const name of names) {
    const file = path.join(registryDir(), name);
    try {
      const d = JSON.parse(fs.readFileSync(file, "utf8")) as { title?: unknown };
      if (typeof d.title === "string" && d.title.startsWith(REGISTRY_TITLE)) {
        fs.rmSync(file, { force: true });
        removed++;
      }
    } catch {
      /* not ours, or half written */
    }
  }
  return removed;
}

interface Bindable {
  bind(title: string, options: { host: string; port: number }): Promise<{ endpoint: string }>;
}

/** How an outside script reaches a running profile: Playwright (both engines), and CDP when the port is open. */
export async function automation(p: { id?: unknown }) {
  const s = session(p.id);
  if (!s.server) {
    // A persistent context has no public Browser object, but Playwright keeps one.
    const c = s.context as unknown as { browser(): Bindable | null; _browser?: Bindable };
    const browser = c.browser() ?? c._browser;
    if (!browser || typeof browser.bind !== "function") throw new RpcError("this Playwright cannot serve the browser", "unsupported");
    s.server = browser.bind(`${REGISTRY_TITLE}${s.id}`, { host: "127.0.0.1", port: 0 }).then(
      ({ endpoint }) => {
        forgetServed();
        return endpoint;
      },
      (e: unknown) => {
        s.server = null;
        throw e;
      },
    );
  }
  const wsEndpoint = await s.server;
  return {
    id: s.id,
    engine: s.engine,
    playwright: { wsEndpoint, browserType: s.engine === "camouwolf" ? "chromium" : "firefox", version: PLAYWRIGHT_VERSION },
    cdp: s.cdp ? { url: `http://127.0.0.1:${s.cdp.port}`, wsEndpoint: `ws://127.0.0.1:${s.cdp.port}${s.cdp.path}` } : null,
  };
}
