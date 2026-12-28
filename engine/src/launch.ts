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
import { PRODUCT as WOLF_PRODUCT, VirtualDisplay } from "camoucore/camouwolf";
import { attach as attachHumanize } from "camoucore/camoucat/_humanize_playwright.js";
import * as catUtils from "camoucore/camoucat/utils.js";
import { chunkCodePoints, configJson } from "camoucore/launcher/utils.js";
import { type BrowserContext, chromium, firefox, type Page } from "playwright-core";
import { BROWSERS_DIR, DATA_DIR, portableBrowserEnv, TMP_DIR } from "./config.js";
import * as bookmarks from "./bookmarks.js";
import { applyFonts, extrasOf, firefoxPrefs, fontsOf, iccOf } from "./extras.js";
import * as relay from "./relay.js";
import * as links from "./links.js";
import * as logins from "./logins.js";
import * as tunnels from "./tunnels.js";
import * as transfer from "./transfer.js";
import { damagedBuild, ensureWolfAddons } from "./browsers.js";
import { ensureModel } from "fpgen-js";
import * as fingerprint from "./fingerprint.js";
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
  /** A hidden Camouwolf runs headed on an Xvfb display of its own (Linux), not Chromium's headless mode. */
  virtualDisplay?: unknown;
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
  /** Extensions may open tabs and windows of their own (on unless false). */
  addonTabs?: unknown;
  /** Ignore Cross-Origin-Opener-Policy (clicks in cross-origin iframes such as Turnstile). */
  disableCoop?: unknown;
  /** Camouwolf: show where automation clicks (DevTools' click ripple). */
  showCursor?: unknown;
  /** The profile's own browser switches. */
  extraArgs?: unknown;
  /** The profile's own browser preferences (Firefox prefs, or Chromium Preferences keys). */
  extraPrefs?: unknown;
  /** Fonts the profile reports installed: {list, only}. */
  fonts?: unknown;
  /** Camoucat: the display's ICC colour profile, base64. */
  displayProfile?: unknown;
}

interface Session {
  id: string;
  engine: EngineId;
  context: BrowserContext | null;
  state: RunState;
  startedAt: number;
  /** The close was asked for (by the app), not the user closing the window. */
  closing: boolean;
  /** The build's browser it runs: the build is in use until the session has fully ended. */
  executable: string;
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
  /** The Xvfb display a hidden Camouwolf draws on; it ends with the session. */
  display: VirtualDisplay | null;
  traffic: { requests: number; bytes: number; hosts: Map<string, { requests: number; bytes: number }> };
}

const sessions = new Map<string, Session>();
/** Sessions that ended whose browser processes may still be exiting (finish
 * waits for them): their folder and their build are still in use. */
const ending = new Map<string, { s: Session; done: Promise<void> }>();
/** How long Playwright waits for a browser to start before it kills it:
 * shorter than the app's 180 s for profile.launch, so the app hears why. */
const LAUNCH_TIMEOUT_MS = 120_000;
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

function bypassOf(v: unknown): string[] {
  return strings(v)
    .map((h) => h.trim().toLowerCase())
    .filter((h) => /^[*a-z0-9.:\-[\]]+$/.test(h))
    .slice(0, 500);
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

export function prefsFor(engine: EngineId, p: LaunchParams, downloadsDir: string | null): Record<string, unknown> {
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
  // Denied, as for a person who blocked location: the API stays (geo.enabled
  // false would remove navigator.geolocation, which no ordinary Firefox lacks)
  // and getCurrentPosition fails with PERMISSION_DENIED.
  if (blockGeo) prefs["permissions.default.geo"] = 2;
  if (p.passthrough !== true) {
    // A profile's canvas is the same at every launch (PLAN 37), and "Off" is
    // no noise at all: Firefox's own fingerprinting protection randomizes
    // canvas readback with a key that changes at every launch and for every
    // site. The noise camoucore adds when it covers the canvas (Auto with a
    // GPU or OS not this computer's, or On) is its placeholder, which it
    // appends to these overrides, so it is not turned off with this.
    for (const pref of ["privacy.baselineFingerprintingProtection.overrides", "privacy.fingerprintingProtection.overrides"]) {
      prefs[pref] = "-CanvasRandomization,-EfficientCanvasRandomization";
    }
  }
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

/**
 * Camoucat with no identity at all ("Use this machine's real identity").
 * camoucore's Camoucat has no passthrough: without a fingerprint it draws a
 * random one, for any OS, at every launch. Camoucat with no CAMOU_CONFIG is
 * this computer's own Firefox; it gets only the add-ons, certificates and the
 * profile's prefs (CAMOU_PREFS: camoucat.cfg applies them at startup).
 */
async function launchOwnFirefox(opts: Record<string, any>, headless: boolean): Promise<BrowserContext> {
  const executable = String(opts.executable_path);
  const addons = [...((opts.addons as string[] | undefined) ?? [])];
  await catUtils.utilsDeps.addDefaultAddons(addons, opts.exclude_addons, executable);
  const config: Record<string, unknown> = {};
  if (addons.length) config.addons = addons;
  if (opts.allow_addon_new_tab) config.allowAddonNewtab = true;
  if (opts.config?.certificates) config.certificates = opts.config.certificates;
  const prefs: Record<string, unknown> = {
    ...(opts.firefox_user_prefs ?? {}),
    // Written either way: a profile keeps a pref an earlier launch set.
    "permissions.default.image": opts.block_images === true ? 2 : 1,
    "media.peerconnection.enabled": opts.block_webrtc !== true,
    "webgl.disabled": opts.block_webgl === true,
    "browser.tabs.remote.useCrossOriginOpenerPolicy": opts.disable_coop !== true,
  };
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries((opts.env as NodeJS.ProcessEnv | undefined) ?? process.env)) {
    if (v !== undefined && !/^CAMOU_(CONFIG|PREFS)_\d+$/.test(k)) env[k] = v;
  }
  if (Object.keys(config).length) env.CAMOU_CONFIG_1 = catUtils.pyJsonDumpsAscii(config);
  Object.assign(env, catUtils.getPrefEnvVars(prefs));
  const context = await firefox.launchPersistentContext(String(opts.user_data_dir), {
    executablePath: executable,
    headless,
    args: (opts.args as string[] | undefined) ?? [],
    proxy: opts.proxy,
    firefoxUserPrefs: prefs as Record<string, string | number | boolean>,
    env,
    timeout: opts.timeout,
    // The window is this computer's, at its own size.
    viewport: null,
  });
  const hostOs = ({ win: "windows", mac: "macos", lin: "linux" } as const)[catUtils.utilsDeps.osName()];
  return opts.humanize ? attachHumanize(context, opts.humanize, hostOs) : context;
}

/** Runs Firefox once, hidden, until it has made places.sqlite. */
async function createPlaces(opts: Record<string, unknown>, userDataDir: string) {
  const ctx = opts.passthrough
    ? await launchOwnFirefox(opts, true)
    : await NewCatBrowser(firefox, { ...(opts as object), headless: true, persistent_context: true });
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

/**
 * Camoucat's built options with location blocked: no position in its config.
 * Camoucat hands a page the position its config carries whatever the
 * permission says, and one gets there without the user: camoucore's GeoIP
 * (on when the time zone or language follows the IP) adds the exit's, and
 * the user's own overrides may hold one. The pref (prefsFor) then denies, as
 * for a person who blocked location.
 */
export function withoutPosition(built: Record<string, any>): void {
  const config = fingerprint.launchedConfig("camoucat", built);
  const keys = Object.keys(config).filter((k) => k.startsWith("geolocation:"));
  built.firefoxUserPrefs = { ...(built.firefoxUserPrefs ?? {}), "permissions.default.geo": 2 };
  if (!keys.length) return;
  for (const k of keys) delete config[k];
  const env: Record<string, unknown> = { ...(built.env ?? {}) };
  for (const k of Object.keys(env)) if (/^CAMOU_CONFIG_\d+$/.test(k)) delete env[k];
  // Chunked as camoucore chunks it (catUtils.getEnvVars).
  const size = process.platform === "win32" ? 2047 : 32767;
  chunkCodePoints(configJson(config), size).forEach((chunk, i) => (env[`CAMOU_CONFIG_${i + 1}`] = chunk));
  built.env = env;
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

/**
 * A display for a hidden browser to draw on: Xvfb, on Linux. Null where there
 * is none to start (another OS, Xvfb not installed): the launch then runs
 * headless, and the log says why once.
 */
let xvfbMissingSaid = false;
function hiddenDisplay(): VirtualDisplay | null {
  if (process.platform !== "linux") return null;
  const display = new VirtualDisplay(WOLF_PRODUCT, false);
  try {
    display.xvfbPath;
    return display;
  } catch {
    if (!xvfbMissingSaid) log("warn", "Xvfb is not installed, so hidden Camouwolf profiles run in Chromium's headless mode; install the xvfb package for a virtual display");
    xvfbMissingSaid = true;
    return null;
  }
}

function finish(s: Session, state: "closed" | "crashed", reason?: string) {
  // This session only: a kill's delayed finish must not end the next session
  // of the same profile, opened again in the meantime.
  if (sessions.get(s.id) !== s) return;
  for (const t of s.timers) clearInterval(t);
  sessions.delete(s.id);
  const runSeconds = Math.round((Date.now() - s.startedAt) / 1000);
  const relayed = relay.stats(s.id);
  void relay.stop(s.id);
  if (s.tunnel) tunnels.stop(s.tunnel);
  // The relay sees every byte (websockets too); the page events only finished requests.
  const traffic = { requests: s.traffic.requests, bytes: relayed ? relayed.up + relayed.down : s.traffic.bytes };
  // The app encrypts or clears the folder on "closed": only once nothing writes to it.
  const done = waitGone(s.userDataDir)
    .then(() => {
      removeQuietly(s.ephemeralDir);
      emit(s, state, { runSeconds, traffic, ...(reason ? { reason } : {}) });
    })
    .finally(() => {
      // Once the browser is gone: it draws on the display until then.
      s.display?.kill();
      if (ending.get(s.id)?.s === s) ending.delete(s.id);
    });
  ending.set(s.id, { s, done });
}

/** Builds' browsers in use, by profile: starting, open, or still exiting. */
export function executablesInUse(): { id: string; executable: string }[] {
  return [...sessions.values(), ...[...ending.values()].map((e) => e.s)].map((s) => ({ id: s.id, executable: s.executable }));
}

/* ------------------------------------------------------------ API */

export async function launch(p: LaunchParams) {
  const id = str(p.id, "id");
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new RpcError("bad profile id", "bad_request");
  if (sessions.has(id)) throw new RpcError("the profile is already open", "running");
  // The profile's last browser is still exiting (killed a moment ago): it
  // holds the folder, and a browser started on it now cannot lock it. Its
  // "closed" goes out first. Nothing below awaits until the session is set.
  await ending.get(id)?.done;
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
  // The profile's own switches and prefs; the app's prefs below win over them.
  const extras = extrasOf(p.extraArgs, p.extraPrefs);
  const own = engine === "camouwolf" ? { prefs: extras.prefs, dropped: [] as string[] } : firefoxPrefs(extras.prefs);
  const dropped = [...extras.dropped, ...own.dropped];
  if (dropped.length) log("warn", `left out of the launch (the app sets these, or they would bypass the proxy): ${dropped.join(", ")}`);
  const prefs = { ...own.prefs, ...prefsFor(engine, p, downloadsDir) };
  if (managed?.marks.length || importMarks.some((m) => m.root === "bar")) {
    // Show the bar the group's folder (or imported bookmarks) sit on.
    if (engine === "camouwolf") prefs["bookmark_bar.show_on_all_tabs"] = true;
    else prefs["browser.toolbars.bookmarks.visibility"] = "always";
  }

  const ephemeralDir = ephemeral ? fs.mkdtempSync(path.join(ephemeralRoot(), `${id.slice(0, 8)}-`)) : null;
  const userDataDir = ephemeralDir ?? within(DATA_DIR, p.userDataDir, "userDataDir");
  fs.mkdirSync(userDataDir, { recursive: true });
  if (downloadsDir) fs.mkdirSync(downloadsDir, { recursive: true });
  // A profile given saved passwords (import) fills them: its password manager stays on.
  Object.assign(prefs, logins.managerPrefs(engine, userDataDir));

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
    // A person drives this browser: an extension's welcome page, options or
    // wallet popup opens as it does in any browser.
    allow_addon_new_tab: p.addonTabs !== false,
    disable_coop: p.disableCoop === true,
    telemetry: !["CAMOUWOLF_TELEMETRY", "CAMOUCAT_TELEMETRY"].some((k) => ["0", "false", "off"].includes((process.env[k] ?? "").toLowerCase())),
  };
  if (passthrough) {
    // camoucore's Camouwolf takes it; its Camoucat has none (it would draw a
    // random identity), so launchOwnFirefox starts Camoucat without one.
    opts.passthrough = true;
  } else {
    // The record, its kept identity, the OS, languages and canvas noise are
    // added once the session is set (fingerprint.launchIdentity): giving an
    // older record its identity takes a moment.
    // Always a decision, never left out: camoucore's Camoucat turns GeoIP on
    // by itself for a proxied launch without one (it misreads a position set
    // by hand as missing), then looks the exit IP up through the proxy and
    // downloads the database inside the launch. The app decided already
    // (launcher.rs: only values left on Auto, and only with the database).
    opts.geoip = p.geoip === true;
    if (Object.keys(config).length) opts.config = config;
  }
  if (extras.args.length) opts.args = [...extras.args];
  if (remoteDebugging) {
    // Port 0: Chromium picks a free one and writes it to DevToolsActivePort.
    opts.args = [...((opts.args as string[] | undefined) ?? []), "--remote-debugging-port=0"];
    fs.rmSync(path.join(userDataDir, "DevToolsActivePort"), { force: true });
  }
  if (engine === "camouwolf" && p.showCursor === true) opts.show_cursor = true;
  if (engine === "camouwolf") {
    opts.chromium_prefs = prefs;
    // camoucore grants the position GeoIP gives (geolocation:* keys) through
    // Playwright's geolocation option and permission, which win over the
    // blocking content setting. The key present but empty keeps it from
    // adding either (camouwolf contextDefaults), so the setting refuses.
    if (p.geolocation === "block") opts.geolocation = undefined;
  } else {
    opts.firefox_user_prefs = prefs;
    // A profile last run by a newer Camoucat build makes Firefox stop at its
    // "you've launched an older version" dialog, which nothing here can
    // answer: the launch hung until it timed out. The build is the one the
    // user pinned or made the default, and the app tells them about the
    // step back (launcher.rs), so the older build opens the profile.
    opts.env = { ...process.env, MOZ_ALLOW_DOWNGRADE: "1" };
  }
  // Portable: the browser's home is inside the data folder (config.ts).
  const portableEnv = portableBrowserEnv((opts.env as NodeJS.ProcessEnv | undefined) ?? process.env);
  if (portableEnv) opts.env = portableEnv;
  if (p.humanize === true) opts.humanize = true;
  // Playwright kills a browser that does not come up in time, so a stuck
  // start ends with an error instead of a browser left half open.
  opts.timeout = LAUNCH_TIMEOUT_MS;

  const s: Session = {
    id,
    engine,
    context: null,
    state: "starting",
    startedAt: Date.now(),
    closing: false,
    executable,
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
    display: null,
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
      // leave, and HTTP otherwise, where Camouwolf knows UDP is gone.
      const udp = carriesUdp(proxy) || !!rotation?.pool.some(carriesUdp);
      // Camoucat 159 offers a SOCKS5 proxy no login method, so its relay port
      // takes SOCKS5 without one (loopback only; HTTP there still needs the
      // password), and it reads UDP answers only from addresses.
      const cat = engine === "camoucat";
      // Camoucat's driver skips the proxy for any host that merely ends with
      // an entry ("only.example.com" also lets "notonly.example.com" out, and
      // "*.example.com" matches nothing), so its relay applies the list:
      // listed hosts go straight out from there, as the browser would send them.
      const r = await relay.start(id, first, { socksNoAuth: cat, udpNamesAsIp: cat, bypass: cat ? bypass : [] });
      const browserBypass = !cat && bypass.length ? bypass.join(",") : undefined;
      if (!udp) opts.proxy = { server: r.server, username: r.username, password: r.password, bypass: browserBypass };
      else if (engine === "camouwolf") opts.proxy = { server: r.socksServer, username: r.username, password: r.password, bypass: browserBypass };
      else opts.proxy = { server: r.socksServer, bypass: browserBypass };
      if (cat) {
        // Camoucat 159 sends WebRTC's UDP (STUN, TURN, peer checks) straight
        // from this machine whatever the proxy, so a site's own STUN or TURN
        // server learns the real IP. No ICE pref keeps it in (proxy_only,
        // relay_only, force_ice_tcp, force_interface, tried against a STUN and
        // a TURN server): WebRTC is off for a proxied Camoucat profile.
        opts.block_webrtc = true;
      }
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
  // What the browser presents, read from the options it starts with.
  let presented: fingerprint.FingerprintSummary | null = null;
  try {
    const identity = fingerprintFile
      ? await fingerprint.launchIdentity(
          engine,
          fingerprintFile,
          executable,
          { os: p.os, locale: p.locale, geoip: p.geoip, canvasNoise: p.canvasNoise, blockWebgl: p.blockWebgl },
          p.headless === true,
        )
      : null;
    if (identity) {
      Object.assign(opts, identity.options);
      // The user's own keys (overrides, time zone, position, certificates) win.
      opts.config = { ...identity.config, ...((opts.config as object) ?? {}) };
      const fontNote = applyFonts(engine, opts, fontsOf(p.fonts));
      if (fontNote) log("warn", fontNote);
      if (engine === "camoucat" && p.displayProfile) {
        const icc = iccOf(p.displayProfile);
        if (icc) opts.display_profile = icc;
        else log("warn", "the profile's display colour profile is not an ICC profile; the browser uses its own");
      }
    }
    // camoucore's options are built once, here, and the browser starts with
    // them (from_options): what the app is told it presents is what it got.
    // persistent_context is NewBrowser's, not an option of the browser.
    const build = async () => {
      const { persistent_context: _, ...buildable } = opts;
      const built = await fingerprint.buildOptions(engine, buildable);
      if (engine === "camoucat" && p.geolocation === "block") withoutPosition(built);
      if (identity) presented = fingerprint.summarizeLaunch(engine, built, identity.size, identity.preset);
      return built;
    };
    const kwargs = {
      persistent_context: true as const,
      headless: opts.headless === true,
      humanize: opts.humanize === true ? true : undefined,
      pin_cpu_cores: opts.pin_cpu_cores === true,
      telemetry: opts.telemetry !== false,
    };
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
      if (p.headless === true && p.virtualDisplay === true) {
        // Headed on a display of its own: a page cannot tell it from a window
        // on a desktop, as it sometimes can Chromium's headless mode.
        // launchOptions sizes the display to the identity and starts it.
        const xvfb = hiddenDisplay();
        if (xvfb) {
          s.display = xvfb;
          opts.headless = false;
          opts.virtual_display = xvfb;
          kwargs.headless = false;
        }
      }
      const built = await build();
      const sandbox = wolfSandbox !== false;
      try {
        context = await NewWolfBrowser(chromium, { ...kwargs, from_options: { ...built, chromiumSandbox: sandbox } });
        if (sandbox) wolfSandbox = true;
      } catch (e) {
        // This launch tried the sandbox and the system refused it (launches
        // that ran at the same time each find out on their own).
        if (!sandbox || !/no usable sandbox|sandboxing failed/i.test(e instanceof Error ? e.message : String(e))) throw e;
        if (wolfSandbox !== false) log("warn", "Chromium's sandbox is not available on this system (user namespaces are blocked); browsers run without it");
        wolfSandbox = false;
        context = await NewWolfBrowser(chromium, { ...kwargs, from_options: { ...built, chromiumSandbox: false } });
      }
    } else if (passthrough) {
      context = await launchOwnFirefox(opts, p.headless === true);
    } else {
      context = await NewCatBrowser(firefox, { ...kwargs, from_options: await build() });
    }
  } catch (e) {
    // What the relay met upstream: camoucore's exit lookup only sees the
    // relay's "502 Bad Gateway", not that the proxy refused the login.
    const relayed = sessions.get(id) === s ? relay.stats(id) : null;
    // Unless a kill already ended this session (finish stopped its relay),
    // and the id may belong to a new session by now.
    if (sessions.get(id) === s) {
      sessions.delete(id);
      void relay.stop(id);
      if (s.tunnel) tunnels.stop(s.tunnel);
    }
    removeQuietly(ephemeralDir);
    s.display?.kill();
    const message = e instanceof Error ? e.message : String(e);
    emit(s, "closed", { error: message });
    // A build with files gone fails with the browser's loader log ("libxul.so:
    // cannot open shared object file"): say what is wrong and what fixes it.
    const damaged = damagedBuild(executable);
    if (damaged) throw new RpcError(`${damaged}; use Repair on the Browsers page to download it again`, "damaged");
    if ((e as { name?: string })?.name === "TimeoutError") {
      throw new RpcError(`the browser did not start within ${LAUNCH_TIMEOUT_MS / 1000} s and was stopped`, "timeout");
    }
    if (relayed?.loginRefused) throw new RpcError(`${relayed.lastError ?? "the proxy refused the login"}; check the proxy's username and password`, "proxy_auth");
    if ((e as { name?: string })?.name === "InvalidIP") {
      throw new RpcError(`the browser did not start: ${message}${relayed?.lastError ? ` (the proxy: ${relayed.lastError})` : ""}`, "proxy");
    }
    throw new RpcError(`the browser did not start: ${message}`, "launch");
  }
  if (sessions.get(id) !== s) {
    // Killed while it started (the app gave up waiting): nothing may be left
    // running that the app no longer follows.
    await context.close().catch(() => undefined);
    throw new RpcError("the launch was stopped before the browser was ready", "launch");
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
  // The identity sites get, for the app to show (a browser update moves the
  // version; a smaller display fits the screen): null for passthrough.
  return { id, state: s.state, startedAt: s.startedAt, userDataDir, imported: imports, fingerprint: presented };
}

/**
 * Adds cookies in batches; a batch the browser refuses is retried one by one.
 * Camoucat drops some cookies without an error, so the count is checked
 * against what the browser holds afterwards.
 */
export async function addCookies(context: BrowserContext, engine: EngineId, list: transfer.Cookie[]) {
  const now = Date.now() / 1000;
  const shaped = list.map((raw) => {
    // Past 400 days Camoucat drops the cookie, Chromium caps it: cap it for both.
    const c = transfer.capped(raw, now);
    // Chromium refuses SameSite=None without Secure.
    const sameSite = c.sameSite === "None" && !c.secure && engine === "camouwolf" ? ("Lax" as const) : c.sameSite;
    const base = { name: c.name, value: c.value, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite };
    // A domain without a leading dot is host-only: give it as a URL so it stays so.
    if (c.domain.startsWith(".")) return { ...base, domain: c.domain, path: c.path };
    return { ...base, url: `${c.secure ? "https" : "http"}://${c.domain}${c.path.startsWith("/") ? c.path : "/"}` };
  });
  // Indexes in `list` of the cookies the browser refused.
  const refused = new Set<number>();
  for (let i = 0; i < shaped.length; i += 200) {
    const batch = shaped.slice(i, i + 200);
    try {
      await context.addCookies(batch);
    } catch {
      for (let j = 0; j < batch.length; j++) {
        try {
          await context.addCookies([batch[j]]);
        } catch {
          refused.add(i + j);
        }
      }
    }
  }
  // Juggler (Camoucat) does not report a cookie Firefox refuses: look for each one in the browser.
  // An expired cookie is not looked for: the browser deletes it, as it would one a site sets.
  if (refused.size < list.length) {
    try {
      const host = (d: string) => d.toLowerCase().replace(/^\[|\]$/g, "");
      const held = new Set((await context.cookies()).map((c) => `${host(c.domain)}\n${c.name}`));
      list.forEach((c, i) => {
        if (!(c.expires > 0 && c.expires <= now) && !held.has(`${host(c.domain)}\n${c.name}`)) refused.add(i);
      });
    } catch (e) {
      log("warn", `could not check the cookies: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const cookiesFailed = refused.size;
  const cookies = list.length - cookiesFailed;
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
export function liveSession(id: unknown): { engine: EngineId; context: BrowserContext; userDataDir: string } | null {
  const s = typeof id === "string" ? sessions.get(id) : undefined;
  return s?.context && s.state !== "closing" && s.state !== "closed" ? { engine: s.engine, context: s.context, userDataDir: s.userDataDir } : null;
}

/** Whether anything of the profile is up: its data folder is then in use. */
export function inUse(id: unknown): boolean {
  return typeof id === "string" && (sessions.has(id) || ending.has(id));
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
  // The context's close event may never come from a killed browser. Kept
  // with the session's timers: a close event that finishes it first clears it.
  s.timers.push(setTimeout(() => finish(s, "closed", "killed"), 1500));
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
