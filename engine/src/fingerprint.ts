/**
 * Fingerprints for profiles. A profile keeps the whole fpgen record it was
 * given (fingerprint.json in its folder, a few hundred KB) and launches with
 * it every time, so it looks like the same machine on every visit.
 *
 * camoucore does not launch a record as it is: it fits it to the computer it
 * runs on (this computer's core count and display, the installed build's
 * version, a GPU that agrees with the screen) and draws some values again at
 * every launch (Camouwolf's memory and canvas token). So a record is resolved
 * once, with camoucore's own launch code for the installed build and no
 * browser, and the values a launch would otherwise derive again are kept
 * beside it in fingerprint.json ("$identity"). Every launch hands them to
 * camoucore as the caller's own, which it keeps: the profile is one machine at
 * every launch, headless or not, here or on another computer. Only the browser
 * version follows the installed build, as it must. The summary the app shows
 * is read from the same launch options, so it is what sites get.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureModel } from "fpgen-js";
import * as catFp from "camoucore/camoucat/fingerprints.js";
import * as catUtils from "camoucore/camoucat/utils.js";
import * as wolfFp from "camoucore/camouwolf/fingerprints.js";
import * as wolfUtils from "camoucore/camouwolf/utils.js";
import { firefoxGpus } from "camoucore/camoucat/webgl.js";
import { chromeGpus } from "camoucore/camouwolf/webgl.js";
import { hasDisplay, largestDisplay } from "camoucore/display.js";
import { createRequire } from "node:module";
import { BROWSERS_DIR, DATA_DIR, portableBrowserEnv } from "./config.js";
import { RpcError } from "./errors.js";
import { log } from "./rpc.js";

const require_ = createRequire(import.meta.url);

export type TargetOs = "windows" | "macos" | "linux";
const ALL_OS: readonly TargetOs[] = ["windows", "macos", "linux"];

function hostKey(): "win" | "mac" | "lin" {
  if (process.platform === "win32") return "win";
  if (process.platform === "darwin") return "mac";
  return "lin";
}

const HOST_OS: Record<"win" | "mac" | "lin", TargetOs> = { win: "windows", mac: "macos", lin: "linux" };

/** The identities each engine can claim on this machine. Camouwolf cannot
 * render as macOS off a Mac (fonts, GPU), Camoucat can claim any. */
export function osTargets(): Record<string, TargetOs[]> {
  return {
    camouwolf: [...(wolfUtils.ALLOWED_OS_TARGETS[hostKey()] as readonly TargetOs[])],
    camoucat: [...ALL_OS],
  };
}

export interface ScreenBounds {
  minWidth?: number | null;
  maxWidth?: number | null;
  minHeight?: number | null;
  maxHeight?: number | null;
}

/** The profile settings that shape what a launch presents, besides the record. */
export interface IdentitySettings {
  /** The profile's OS: one, or "auto". */
  os?: unknown;
  /** Languages set by hand: "fr-FR", or a list ("vi-VN, vi, en-US"); empty for auto. */
  locale?: unknown;
  /** The launch places the identity by its IP, languages included. */
  geoip?: unknown;
  /** true, false or null (camoucore decides). */
  canvasNoise?: unknown;
  blockWebgl?: unknown;
  /** camoucore config keys set by hand (fingerprintOptions.overrides). */
  overrides?: unknown;
  /** The installed build the profile opens with: the browser version is its own. */
  executable?: unknown;
}

export interface GenerateParams extends IdentitySettings {
  engine?: unknown;
  /** One OS, a list to pick from, or empty for any this engine can claim. */
  os?: unknown;
  screen?: unknown;
  cpu?: unknown;
  /** Camouwolf: the exact core count to claim. */
  cores?: unknown;
  /** A GPU fpgen recorded on the one OS asked for ({vendor, renderer}, from fingerprint.gpus): the identity is drawn from a machine with it. */
  gpu?: unknown;
  /** "random" (fpgen, the default) or "preset" (a real device, Camoucat only). */
  source?: unknown;
  /** With source "preset": which one ({os, index} from fingerprint.presets); none picks at random. */
  preset?: unknown;
  /** Parts of the record in `dir` to carry into the new one (see KEEP_GROUPS). */
  keep?: unknown;
  /** Where to write the record: a folder inside the data dir. */
  dir?: unknown;
}

/** The parts of a record a regenerate can keep, and the record keys each covers. */
export const KEEP_GROUPS: Record<string, string[]> = {
  screen: ["screen", "window", "windowComponents", "matchMedia"],
  gpu: ["gpu", "gpuInfo", "webgl", "webgl2"],
  hardware: ["memory"],
  fonts: ["allFonts", "baseFonts"],
  voices: ["voices", "voiceLocale"],
  audio: ["audio"],
  media: ["mediaDevices", "devices"],
  battery: ["battery"],
};
/** navigator fields kept with a group. */
const KEEP_NAVIGATOR: Record<string, string[]> = {
  hardware: ["hardwareConcurrency", "deviceMemory"],
};
/** The kept identity's config keys each group covers (see identityKey). */
const KEEP_IDENTITY: Record<string, (key: string) => boolean> = {
  screen: (k) => k.startsWith("screen.") || k.startsWith("window."),
  gpu: (k) => k.startsWith("webGl:"),
  hardware: (k) => k === "navigator.hardwareConcurrency" || k === "navigator.deviceMemory" || k.startsWith("cpu:"),
  // Camoucat: the lists camoucore drew (a Camouwolf launch reads the record's).
  fonts: (k) => k === "fonts",
  voices: (k) => k === "voices" || k === "voices:speechd",
};

/** Marks a record that is a real-device preset rather than an fpgen draw. */
const PRESET_KEY = "$preset";
/** The resolved identity kept beside the record (see the top of this file). */
const IDENTITY_KEY = "$identity";
/** The language a launch speaks when none is set and no IP places it: fpgen
 * draws the record for it, and Camoucat's Firefox speaks it by itself. */
const DEFAULT_LOCALE = "en-US";

export interface Identity {
  /** camoucore config keys every launch passes as the caller's: the core
   * count, the memory (Camouwolf), the screen and window, the GPU and CPU
   * (Camoucat). camoucore keeps a caller's key where it would otherwise take
   * this computer's value or draw one again. */
  config: Record<string, unknown>;
  /** Camouwolf: the profile's canvas farbling token. camoucore draws a new
   * one at every launch, which changes the canvas a site reads each time. */
  canvasToken?: string;
}

/** Whether a launched config key is one the identity keeps. Not the user
 * agent: its version follows the installed build. Camoucat's fonts and
 * voices are not the record's: camoucore draws them from a seed of the whole
 * record, so a regenerate that keeps them must carry the drawn lists. */
function identityKey(engine: string, key: string): boolean {
  if (key === "navigator.hardwareConcurrency" || key.startsWith("screen.") || key.startsWith("window.")) return true;
  if (engine === "camouwolf") return key === "navigator.deviceMemory";
  return (
    key === "webGl:vendor" ||
    key === "webGl:renderer" ||
    key === "cpu:arch" ||
    key === "cpu:manufacturer" ||
    key === "fonts" ||
    key === "voices" ||
    key === "voices:speechd"
  );
}

export interface FingerprintSummary {
  /** A real-device preset (Camoucat), not an fpgen draw. */
  preset?: boolean;
  engine: string;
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

function pickOs(engine: string, value: unknown): TargetOs[] {
  const allowed = osTargets()[engine];
  const wanted = (Array.isArray(value) ? value : value ? [value] : []).map(String);
  if (wanted.length === 0 || wanted.includes("auto")) return allowed;
  const bad = wanted.filter((o) => !allowed.includes(o as TargetOs));
  if (bad.length) throw new RpcError(`${engine} cannot claim ${bad.join(", ")} on this machine`, "unsupported_os");
  return wanted as TargetOs[];
}

function screenOf(value: unknown): ScreenBounds | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? Math.round(x) : null);
  const bounds = { minWidth: num(v.minWidth), maxWidth: num(v.maxWidth), minHeight: num(v.minHeight), maxHeight: num(v.maxHeight) };
  return Object.values(bounds).some((x) => x !== null) ? bounds : null;
}

function cpuOf(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object") return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if ((k === "arch" || k === "manufacturer") && typeof v === "string" && v) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** The languages set by hand, as a list ("vi-VN, vi" or ["vi-VN", "vi"]). */
export function localesOf(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return list.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
}

function localeOf(value: unknown): string {
  const first = localesOf(value)[0];
  return first && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(first) ? first : DEFAULT_LOCALE;
}

function osOfRecord(fp: Record<string, any>): TargetOs {
  const s = String(fp.os ?? fp.navigator?.platform ?? "").toLowerCase();
  if (s.includes("win")) return "windows";
  if (s.includes("mac")) return "macos";
  return "linux";
}

/** The OS a record (or a preset) claims. */
function recordOs(record: Record<string, any>): TargetOs {
  return record[PRESET_KEY] ? osOfRecord({ navigator: record[PRESET_KEY].navigator ?? {} }) : osOfRecord(record);
}

function osOfUserAgent(ua: string): TargetOs {
  if (/Windows/.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/.test(ua)) return "macos";
  return "linux";
}

/** The parts of fingerprint.json: the record camoucore gets, and the kept
 * identity. camoucore must not see the latter: the record is the seed of
 * everything it draws from it (fonts, voices, WebGL parameters). */
export function splitRecord(raw: Record<string, any>): { record: Record<string, any>; identity: Identity | null } {
  const { [IDENTITY_KEY]: kept, ...record } = raw;
  const identity = kept && typeof kept === "object" && kept.config && typeof kept.config === "object" ? (kept as Identity) : null;
  return { record, identity };
}

/** The summary of a record alone, before it is resolved for a build (no
 * build installed yet): what was drawn, not yet what a launch presents. */
export function summarize(engine: string, raw: Record<string, any>, size: number): FingerprintSummary {
  const { record: fp } = splitRecord(raw);
  if (fp[PRESET_KEY]) return summarizePreset(engine, fp[PRESET_KEY], size);
  const nav = fp.navigator ?? {};
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  return {
    engine,
    os: osOfRecord(fp),
    browser: String(fp.browser ?? ""),
    userAgent: String(nav.userAgent ?? ""),
    platform: String(nav.platform ?? ""),
    screen: { width: num(fp.screen?.width) ?? 0, height: num(fp.screen?.height) ?? 0 },
    window: { width: num(fp.window?.outerWidth) ?? 0, height: num(fp.window?.outerHeight) ?? 0 },
    devicePixelRatio: num(fp.window?.devicePixelRatio),
    gpu: { vendor: String(fp.webgl?.vendor ?? fp.gpu?.vendor ?? ""), renderer: String(fp.webgl?.renderer ?? fp.gpu?.renderer ?? "") },
    cores: num(nav.hardwareConcurrency),
    memory: num(nav.deviceMemory),
    languages: Array.isArray(nav.languages) ? nav.languages.map(String) : [],
    timezone: typeof fp.intl?.timeZone === "string" ? fp.intl.timeZone : null,
    generatedAt: new Date().toISOString(),
    size,
  };
}

function summarizePreset(engine: string, preset: Record<string, any>, size: number): FingerprintSummary {
  const nav = preset.navigator ?? {};
  const scr = preset.screen ?? {};
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  return {
    engine,
    os: osOfRecord({ navigator: nav }),
    browser: "Firefox",
    userAgent: String(nav.userAgent ?? ""),
    platform: String(nav.platform ?? ""),
    screen: { width: num(scr.width) ?? 0, height: num(scr.height) ?? 0 },
    window: { width: num(scr.availWidth) ?? 0, height: num(scr.availHeight) ?? 0 },
    devicePixelRatio: num(scr.devicePixelRatio),
    gpu: { vendor: String(preset.webgl?.unmaskedVendor ?? ""), renderer: String(preset.webgl?.unmaskedRenderer ?? "") },
    cores: num(nav.hardwareConcurrency),
    memory: null,
    languages: [],
    timezone: null,
    generatedAt: new Date().toISOString(),
    size,
    preset: true,
  } as FingerprintSummary;
}

/* ------------------------------------------------------------ launch options */

/** Whether Camouwolf farbles this identity's canvas: as camoucore decides,
 * when noise is on, or left to it, for an identity on another OS. */
function farbles(engine: string, record: Record<string, any>, canvasNoise: unknown): boolean {
  if (engine !== "camouwolf") return false;
  if (typeof canvasNoise === "boolean") return canvasNoise;
  return recordOs(record) !== HOST_OS[hostKey()];
}

/**
 * camoucore's launch options for the identity: the record, the kept values as
 * the caller's config, and the settings that shape it. The launch adds the
 * rest (proxy, prefs, the user's own config keys, which win).
 */
export function identityOptions(engine: string, raw: Record<string, any>, s: IdentitySettings): Record<string, unknown> {
  const { record, identity } = splitRecord(raw);
  const opts: Record<string, unknown> = {
    // A core count camoucore derives is this computer's unless the browser
    // can be pinned to the drawn one; a kept count is pinned as well
    // (pinnedCoreCount), so what a page measures agrees with what it reads.
    pin_cpu_cores: true,
  };
  if (record[PRESET_KEY]) opts.fingerprint_preset = record[PRESET_KEY];
  else opts.fingerprint = record;
  if (typeof s.os === "string" && s.os && s.os !== "auto") opts.os = s.os;
  const config: Record<string, unknown> = { ...(identity?.config ?? {}) };
  if (identity?.canvasToken && farbles(engine, record, s.canvasNoise)) config["canvas:farblingToken"] = identity.canvasToken;
  opts.config = config;
  if (typeof s.canvasNoise === "boolean") opts.canvas_noise = s.canvasNoise;
  if (s.blockWebgl === true) opts.block_webgl = true;
  const locale = localesOf(s.locale);
  if (locale.length) opts.locale = locale.length === 1 ? locale[0] : locale;
  // Chromium with no language given speaks this computer's (LANG), so it is
  // named: the record was drawn for it, and Camoucat speaks it by itself.
  else if (engine === "camouwolf" && s.geoip !== true) opts.locale = DEFAULT_LOCALE;
  return opts;
}

/** camoucore's own launch options for `opts`, as NewBrowser builds them,
 * without starting a browser. */
export async function buildOptions(engine: string, opts: Record<string, unknown>): Promise<Record<string, any>> {
  return engine === "camouwolf" ? wolfUtils.launchOptions(opts as never) : catUtils.launchOptions(opts as never);
}

/** The identity a set of launch options hands the browser (CAMOU_CONFIG). */
export function launchedConfig(engine: string, built: Record<string, any>): Record<string, any> {
  if (engine === "camouwolf") return wolfUtils.launchConfig(built);
  const blob = catUtils.camouConfigBlob(built);
  return blob ? (JSON.parse(blob) as Record<string, any>) : {};
}

/** navigator.languages of Camoucat's Firefox for a config: the list set, or
 * the locale and its language (fr-FR: fr-FR, fr), en-US by default. */
function firefoxLanguages(c: Record<string, any>): string[] {
  const all = typeof c["locale:all"] === "string" ? localesOf(c["locale:all"]) : [];
  if (all.length) return all;
  const language = typeof c["locale:language"] === "string" ? c["locale:language"] : "";
  const region = typeof c["locale:region"] === "string" ? c["locale:region"] : "";
  if (!language) return [DEFAULT_LOCALE, DEFAULT_LOCALE.split("-")[0]];
  return region ? [`${language}-${region}`, language] : [language];
}

/** window.devicePixelRatio of Camoucat's Firefox for a ratio set: Firefox
 * keeps it as a whole number of app units (60 to a CSS pixel) per device
 * pixel, so 1.75 reads as 60/34 = 1.7647... in a page. */
export function firefoxPixelRatio(dpr: number): number {
  return 60 / Math.max(1, Math.round(60 / dpr));
}

/** What a page reads of the identity these launch options present. */
export function summarizeLaunch(engine: string, built: Record<string, any>, size: number, preset = false): FingerprintSummary {
  const c = launchedConfig(engine, built);
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const ua = String(c["navigator.userAgent"] ?? "");
  const dpr = num(c["window.devicePixelRatio"]);
  const webglOff =
    engine === "camouwolf"
      ? (built.args ?? []).some((a: unknown) => a === "--disable-webgl")
      : built.firefoxUserPrefs?.["webgl.disabled"] === true;
  return {
    ...(preset ? { preset: true } : {}),
    engine,
    os: osOfUserAgent(ua),
    browser: engine === "camouwolf" ? "Chrome" : "Firefox",
    userAgent: ua,
    platform: String(c["navigator.platform"] ?? ""),
    screen: { width: num(c["screen.width"]) ?? 0, height: num(c["screen.height"]) ?? 0 },
    window: { width: num(c["window.outerWidth"]) ?? 0, height: num(c["window.outerHeight"]) ?? 0 },
    devicePixelRatio: dpr !== null && engine === "camoucat" ? firefoxPixelRatio(dpr) : dpr,
    gpu: webglOff ? { vendor: "", renderer: "" } : { vendor: String(c["webGl:vendor"] ?? ""), renderer: String(c["webGl:renderer"] ?? "") },
    cores: num(c["navigator.hardwareConcurrency"]),
    // Firefox has no navigator.deviceMemory.
    memory: engine === "camouwolf" ? num(c["navigator.deviceMemory"]) : null,
    languages: engine === "camouwolf" ? (wolfUtils.launchLanguages(built) ?? []) : firefoxLanguages(c),
    timezone: typeof c.timezone === "string" ? c.timezone : null,
    generatedAt: new Date().toISOString(),
    size,
  };
}

/** The installed build a dry run reads (its version, properties and fonts). */
function executableOf(value: unknown): string | null {
  if (typeof value !== "string" || !value || !path.isAbsolute(value)) return null;
  const resolved = path.resolve(value);
  const root = path.resolve(BROWSERS_DIR);
  if (!resolved.startsWith(root + path.sep)) throw new RpcError("executable is outside the browsers folder", "bad_request");
  return fs.existsSync(resolved) ? resolved : null;
}

/** Build the options of a launch on this computer's display, with no profile window. */
function dryRun(engine: string, executable: string, opts: Record<string, unknown>): Promise<Record<string, any>> {
  // camoucore makes the browser's folder under HOME (~/.camoucat,
  // ~/.config/camouwolf) and starts a hidden browser to read the GPU, both
  // with this environment: in portable mode the one a launch has, so neither
  // writes into the real home (config.ts).
  const env = portableBrowserEnv(process.env);
  return buildOptions(engine, {
    ...opts,
    ...(env ? { env } : {}),
    executable_path: executable,
    // A launch with a window: the screen is fitted to the display here, once,
    // and a headless launch then presents the same one.
    headless: false,
    addons: [],
    exclude_addons: ["UBO"],
  });
}

/** The user's own config keys a launch passes: those the build reads. */
function userConfig(engine: string, executable: string, overrides: unknown): Record<string, unknown> {
  if (!overrides || typeof overrides !== "object") return {};
  const known = new Set(properties({ engine, executable }).map((x) => x.property));
  return Object.fromEntries(
    Object.entries(overrides as Record<string, unknown>).filter(([k, v]) => v !== null && v !== undefined && v !== "" && (!known.size || known.has(k))),
  );
}

/**
 * Resolve a record for an installed build: run camoucore's launch code once
 * and keep what it fitted to this computer or drew (see the top of this file).
 * camoucore picks the GPU with the canvas setting: Camoucat claims this
 * computer's own for an identity on its OS (its canvas is then this
 * computer's, unchanged), otherwise one drawn for the screen, with canvas
 * noise. `kept` carries a regenerate's kept parts; `cpu` is the maker asked
 * for, which camoucore refuses (cpu=...) when the GPU contradicts it;
 * `cores` a core count asked for.
 */
export async function resolveIdentity(
  engine: string,
  raw: Record<string, any>,
  executable: string,
  s: IdentitySettings,
  opts: { kept?: Identity | null; cpu?: Record<string, string> | null; cores?: number | null; gpu?: [string, string] | null } = {},
): Promise<Identity> {
  const { record } = splitRecord(raw);
  const config: Record<string, unknown> = { ...(opts.kept?.config ?? {}) };
  // A count asked for (Camouwolf's CPU cores) is the caller's, so camoucore
  // keeps it exactly instead of snapping it to this computer's.
  if (opts.cores) config["navigator.hardwareConcurrency"] = opts.cores;
  // Not the user's config keys: they stay theirs to change.
  const base: Record<string, unknown> = {
    ...identityOptions(engine, record, { os: recordOs(record), locale: s.locale, geoip: s.geoip, canvasNoise: s.canvasNoise }),
    config,
  };
  if (opts.cpu && engine === "camoucat") base.cpu = opts.cpu;
  // Camoucat draws WebGL for the GPU asked for (Camouwolf's record has it).
  if (opts.gpu && engine === "camoucat") base.webgl_config = opts.gpu;
  const built = await dryRun(engine, executable, base);
  const launched = launchedConfig(engine, built);
  return {
    config: Object.fromEntries(Object.entries(launched).filter(([k]) => identityKey(engine, k))),
    ...(engine === "camouwolf" ? { canvasToken: opts.kept?.canvasToken ?? randomBytes(16).toString("hex") } : {}),
  };
}

/** What a launch of this profile presents, read from its launch options (no
 * proxy, so no IP lookup: languages from the IP are known at launch). */
export async function launchSummary(engine: string, raw: Record<string, any>, executable: string, s: IdentitySettings, size: number): Promise<FingerprintSummary> {
  const opts = identityOptions(engine, raw, s);
  opts.config = { ...(opts.config as object), ...userConfig(engine, executable, s.overrides) };
  const built = await dryRun(engine, executable, opts);
  return summarizeLaunch(engine, built, size, !!splitRecord(raw).record[PRESET_KEY]);
}

/**
 * Whether a window can show the kept screen on this computer's display.
 * camoucore fits a screen to the display a window opens on (in CSS pixels,
 * as it measures it); a profile resolved on a larger display (another
 * computer, a monitor unplugged) cannot be shown as it is.
 */
export function fitsDisplay(config: Record<string, unknown>, headless: boolean): boolean {
  if (headless || !hasDisplay(process.env)) return true;
  const display = largestDisplay();
  if (!display) return true;
  const w = Number(config["screen.width"] ?? 0);
  const h = Number(config["screen.height"] ?? 0);
  return w <= display.width && h <= display.height;
}

/** What a launch adds to camoucore's options for the profile's identity. */
export interface LaunchIdentity {
  /** fingerprint (or fingerprint_preset), os, locale, canvas_noise, pin_cpu_cores. */
  options: Record<string, unknown>;
  /** The kept identity's config keys; the user's own keys go over them. */
  config: Record<string, unknown>;
  size: number;
  preset: boolean;
}

/**
 * The identity a launch passes to camoucore. An older profile gets one first
 * (ensureIdentity). On a display smaller than the kept screen, a window
 * launch lets camoucore fit the screen and window as it would: the page then
 * gets that, and the app shows it (the launch returns what it presented).
 */
export async function launchIdentity(engine: string, file: string, executable: string, s: IdentitySettings, headless: boolean): Promise<LaunchIdentity> {
  const raw = await ensureIdentity(engine, file, executable, s);
  const { config, ...options } = identityOptions(engine, raw, s);
  const kept = { ...(config as Record<string, unknown>) };
  if (!fitsDisplay(kept, headless)) {
    log("warn", `the profile's screen (${kept["screen.width"]}x${kept["screen.height"]}) is larger than this display; this launch fits it to the display`);
    for (const k of Object.keys(kept)) if (k.startsWith("screen.") || k.startsWith("window.")) delete kept[k];
  }
  return { options, config: kept, size: fs.statSync(file).size, preset: !!splitRecord(raw).record[PRESET_KEY] };
}

/** Write fingerprint.json so that a reader never sees half of it. */
function writeRecord(file: string, raw: Record<string, any>): number {
  const body = JSON.stringify(raw);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return Buffer.byteLength(body);
}

/**
 * fingerprint.json with its identity resolved for this build: a profile drawn
 * before identities were kept (or on a computer with no build installed) gets
 * one now, from what camoucore makes of its record here, and keeps it. A
 * Camoucat identity kept before its font list was (0.1.0's first builds) gets
 * the list camoucore draws for it, its other keys kept as they are: added
 * fonts (extras.applyFonts) go onto that list.
 */
export async function ensureIdentity(engine: string, file: string, executable: string, s: IdentitySettings): Promise<Record<string, any>> {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, any>;
  const kept = splitRecord(raw).identity;
  if (kept && (engine !== "camoucat" || Array.isArray(kept.config.fonts))) return raw;
  const identity = await resolveIdentity(engine, raw, executable, s, kept ? { kept } : {});
  const next = { ...raw, [IDENTITY_KEY]: identity };
  writeRecord(file, next);
  return next;
}


/* ------------------------------------------------------------ presets */

/** The real-device presets bundled with Camoucat (Firefox 150+). */
function presetBundle(): Record<string, Record<string, any>[]> {
  const bundle = catFp.loadPresets(150) as { presets?: Record<string, Record<string, any>[]> } | null;
  return bundle?.presets ?? {};
}

function gpuOf(value: unknown): [string, string] | null {
  if (!value || typeof value !== "object") return null;
  const g = value as { vendor?: unknown; renderer?: unknown };
  return typeof g.vendor === "string" && g.vendor && typeof g.renderer === "string" && g.renderer ? [g.vendor, g.renderer] : null;
}

/** The GPUs fpgen recorded for an engine on one OS: what the form's GPU list offers. */
export async function gpus(p: { engine?: unknown; os?: unknown }) {
  const os = String(p.os ?? "");
  if (!["windows", "macos", "linux"].includes(os)) throw new RpcError("pick one operating system for a GPU list", "bad_request");
  const list = p.engine === "camouwolf" ? chromeGpus : p.engine === "camoucat" ? firefoxGpus : null;
  if (!list) throw new RpcError(`unknown engine: ${String(p.engine)}`, "bad_request");
  await ensureModel();
  return list(os).map(([vendor, renderer]) => ({ vendor, renderer }));
}

export function presets(p: { os?: unknown }) {
  const bundle = presetBundle();
  const wanted = typeof p.os === "string" && p.os !== "auto" ? [p.os] : Object.keys(bundle);
  return wanted.flatMap((os) =>
    (bundle[os] ?? []).map((preset, index) => ({
      os,
      index,
      userAgent: String(preset.navigator?.userAgent ?? ""),
      cores: preset.navigator?.hardwareConcurrency ?? null,
      screen: `${preset.screen?.width ?? "?"}×${preset.screen?.height ?? "?"}${preset.screen?.devicePixelRatio > 1 ? ` @${preset.screen.devicePixelRatio}x` : ""}`,
      gpu: String(preset.webgl?.unmaskedRenderer ?? "").replace(/, or similar$/, ""),
      voices: Array.isArray(preset.speechVoices) ? preset.speechVoices.length : 0,
    })),
  );
}

function pickPreset(osList: TargetOs[], choice: unknown): Record<string, any> {
  const bundle = presetBundle();
  if (choice && typeof choice === "object") {
    const c = choice as { os?: unknown; index?: unknown };
    const found = bundle[String(c.os)]?.[Number(c.index)];
    if (!found) throw new RpcError("that device preset does not exist", "bad_request");
    return found;
  }
  const pool = osList.flatMap((os) => bundle[os] ?? []);
  if (!pool.length) throw new RpcError("no device preset for that system", "fingerprint");
  return pool[Math.floor(Math.random() * pool.length)];
}

/** Copy the kept parts of `old` into `fresh`; both must claim the same OS. */
export function carryOver(fresh: Record<string, any>, oldRaw: Record<string, any>, keep: string[]): string[] {
  const old = splitRecord(oldRaw).record;
  if (fresh[PRESET_KEY] || old[PRESET_KEY]) return [];
  if (osOfRecord(fresh) !== osOfRecord(old)) return [];
  const kept: string[] = [];
  for (const group of keep) {
    const keys = KEEP_GROUPS[group];
    if (!keys) continue;
    for (const k of keys) if (k in old) fresh[k] = structuredClone(old[k]);
    for (const k of KEEP_NAVIGATOR[group] ?? []) {
      if (old.navigator && k in old.navigator) {
        fresh.navigator = { ...(fresh.navigator ?? {}), [k]: old.navigator[k] };
      }
    }
    kept.push(group);
  }
  return kept;
}

/** The parts of the old identity the kept groups cover: the screen, GPU or
 * hardware a launch presented stay what they were, not only the record's. */
export function keptIdentity(oldRaw: Record<string, any>, groups: string[]): Identity | null {
  const old = splitRecord(oldRaw).identity;
  const covers = groups.map((g) => KEEP_IDENTITY[g]).filter(Boolean);
  if (!old || !covers.length) return null;
  const config = Object.fromEntries(Object.entries(old.config).filter(([k]) => covers.some((c) => c(k))));
  return Object.keys(config).length ? { config } : null;
}

/**
 * A record whose identity was resolved before it kept Camoucat's fonts and
 * voices, with them added: what its launches drew (the same seed, so the same
 * lists), for a regenerate that keeps them.
 */
async function withDrawnLists(engine: string, raw: Record<string, any>, executable: string, s: IdentitySettings, keep: string[]): Promise<Record<string, any>> {
  const { identity } = splitRecord(raw);
  const wanted = keep.filter((g) => g === "fonts" || g === "voices");
  if (engine !== "camoucat" || !identity || !wanted.length) return raw;
  if (wanted.every((g) => Object.keys(identity.config).some(KEEP_IDENTITY[g]))) return raw;
  const drawn = await resolveIdentity(engine, raw, executable, s, { kept: identity });
  return { ...raw, [IDENTITY_KEY]: { ...identity, config: { ...drawn.config, ...identity.config } } };
}

/** The folder must sit inside the app's data dir: the app names it, but a
 * bad path should not let the engine write anywhere else. */
function targetDir(value: unknown): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new RpcError("dir must be an absolute path", "bad_request");
  const resolved = path.resolve(value);
  const root = path.resolve(DATA_DIR);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new RpcError("dir is outside the data folder", "bad_request");
  return resolved;
}

/** How many draws may miss the screen limits before the limits are refused. */
const SCREEN_DRAWS = 12;
/** How many draws may have a GPU that contradicts the CPU maker (Camoucat). */
const CPU_DRAWS = 20;

/** Whether a record's screen is within the limits. camoucore treats them as a
 * wish: with no recorded machine inside them it draws without them. */
export function withinBounds(fp: Record<string, any>, b: ScreenBounds | null): boolean {
  const w = fp.screen?.width;
  const h = fp.screen?.height;
  if (!b || typeof w !== "number" || typeof h !== "number") return true;
  return (!b.minWidth || w >= b.minWidth) && (!b.maxWidth || w <= b.maxWidth) && (!b.minHeight || h >= b.minHeight) && (!b.maxHeight || h <= b.maxHeight);
}

async function drawOnce(
  engine: string,
  osList: TargetOs[],
  locale: string,
  screen: ScreenBounds | null,
  cpu: Record<string, string> | null,
  cores: number | null,
  gpu: [string, string] | null,
): Promise<Record<string, any>> {
  if (engine === "camouwolf") {
    const s = screen ? new wolfFp.Screen(screen) : null;
    // `cores`: the count the identity will report, which the drawn GPU (and,
    // for a Mac, the machine) must fit; fixedCores keeps Mac GPUs that do.
    const fp = (await wolfUtils.drawFingerprint(osList, s, null, gpu, locale, cpu, null, cores ? () => cores : null, cores)) as Record<string, any>;
    if (cores) fp.navigator = { ...(fp.navigator ?? {}), hardwareConcurrency: cores };
    return fp;
  }
  const s = screen ? new catFp.Screen(screen) : null;
  return catFp.generateFingerprint({ os: osList, screen: s }) as Record<string, any>;
}

export async function draw(
  engine: string,
  osList: TargetOs[],
  locale: string,
  screen: ScreenBounds | null,
  cpu: Record<string, string> | null,
  cores: number | null = null,
  gpu: [string, string] | null = null,
) {
  await ensureModel();
  for (let i = 0; i < SCREEN_DRAWS; i++) {
    const fp = await drawOnce(engine, osList, locale, screen, cpu, cores, gpu);
    if (withinBounds(fp, screen)) return fp;
  }
  const b = screen as ScreenBounds;
  const range = (lo?: number | null, hi?: number | null) => `${lo ?? "…"}-${hi ?? "…"}`;
  throw new RpcError(
    `no recorded machine has a screen within ${range(b.minWidth, b.maxWidth)} × ${range(b.minHeight, b.maxHeight)}; widen the screen limits`,
    "fingerprint",
  );
}

export async function generate(p: GenerateParams): Promise<FingerprintSummary> {
  const engine = String(p.engine);
  if (engine !== "camouwolf" && engine !== "camoucat") throw new RpcError(`unknown engine: ${engine}`, "bad_request");
  const dir = p.dir === undefined ? null : targetDir(p.dir);
  const osList = pickOs(engine, p.os);
  const cores = typeof p.cores === "number" && Number.isInteger(p.cores) && p.cores > 0 && p.cores <= 128 ? p.cores : null;
  const executable = executableOf(p.executable);
  const preset = p.source === "preset";
  const gpu = preset ? null : gpuOf(p.gpu);
  if (gpu && osList.length !== 1) throw new RpcError("pick one operating system to choose a GPU", "bad_request");
  if (gpu && engine === "camoucat" && !executable) throw new RpcError("install a Camoucat build to choose a GPU", "bad_request");
  // The language and the display settings shape the summary; the user's own
  // config keys are not kept in the identity (they stay theirs to change).
  const settings: IdentitySettings = { locale: p.locale, geoip: p.geoip, canvasNoise: p.canvasNoise, blockWebgl: p.blockWebgl, overrides: p.overrides };
  // A GPU asked for replaces the one a regenerate would keep.
  const keep = (Array.isArray(p.keep) ? p.keep.map(String) : []).filter((g) => !(gpu && g === "gpu"));
  const oldFile = dir ? path.join(dir, "fingerprint.json") : null;
  let raw: Record<string, any> | null = null;
  try {
    const stored = keep.length && oldFile && fs.existsSync(oldFile) ? (JSON.parse(fs.readFileSync(oldFile, "utf8")) as Record<string, any>) : null;
    const old = stored && executable ? await withDrawnLists(engine, stored, executable, settings, keep) : stored;
    for (let attempt = 1; !raw; attempt++) {
      let fp: Record<string, any>;
      if (preset) {
        if (engine !== "camoucat") throw new RpcError("device presets are Camoucat only", "bad_request");
        fp = { [PRESET_KEY]: pickPreset(osList, p.preset) };
      } else {
        fp = await draw(engine, osList, localeOf(p.locale), screenOf(p.screen), cpuOf(p.cpu), engine === "camouwolf" ? cores : null, engine === "camouwolf" ? gpu : null);
      }
      const kept = old ? keptIdentity(old, carryOver(fp, old, keep)) : null;
      if (!executable) {
        // No build to resolve it for yet: the first launch does.
        raw = fp;
        break;
      }
      try {
        const identity = await resolveIdentity(engine, fp, executable, settings, {
          kept,
          // A preset is a real machine, whose CPU it names.
          cpu: engine === "camoucat" && !preset ? cpuOf(p.cpu) : null,
          cores: engine === "camouwolf" ? cores : null,
          gpu: engine === "camoucat" ? gpu : null,
        });
        raw = { ...fp, [IDENTITY_KEY]: identity };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        // The drawn GPU is no machine with that CPU maker: draw again.
        if (/^cpu=/.test(message) && !preset && attempt < CPU_DRAWS) continue;
        if (/^cpu=/.test(message)) throw new RpcError(`the CPU maker does not fit the graphics card (${message})`, "fingerprint");
        throw e;
      }
    }
  } catch (e) {
    if (e instanceof RpcError) throw e;
    throw new RpcError(`could not generate a fingerprint: ${e instanceof Error ? e.message : String(e)}`, "fingerprint");
  }
  const record = raw as Record<string, any>;
  const size = dir ? writeRecord(path.join(dir, "fingerprint.json"), record) : Buffer.byteLength(JSON.stringify(record));
  if (executable && splitRecord(record).identity) {
    try {
      return await launchSummary(engine, record, executable, settings, size);
    } catch (e) {
      log("warn", `could not read what the fingerprint presents: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return summarize(engine, record, size);
}

/**
 * Summary of a record already on disk (after an import, say). With the build
 * the profile opens with, it is what a launch presents, and a record without
 * an identity gets one (ensureIdentity).
 */
export async function inspect(p: IdentitySettings & { engine: unknown; dir: unknown }): Promise<FingerprintSummary | null> {
  const dir = targetDir(p.dir);
  const file = path.join(dir, "fingerprint.json");
  if (!fs.existsSync(file)) return null;
  const engine = String(p.engine);
  const executable = executableOf(p.executable);
  if (!executable) {
    const body = fs.readFileSync(file, "utf8");
    return summarize(engine, JSON.parse(body), body.length);
  }
  const raw = await ensureIdentity(engine, file, executable, p);
  return launchSummary(engine, raw, executable, p, fs.statSync(file).size);
}

/** The config keys an installed build reads, with their types: the override
 * form offers only these. */
export function properties(p: { engine?: unknown; executable?: unknown }): { property: string; type: string }[] {
  const engine = String(p.engine);
  if (engine !== "camouwolf" && engine !== "camoucat") throw new RpcError(`unknown engine: ${engine}`, "bad_request");
  const candidates: string[] = [];
  if (typeof p.executable === "string" && path.isAbsolute(p.executable)) {
    // Beside the binary, or in the app bundle's Resources on macOS.
    let dir = path.dirname(p.executable);
    for (let i = 0; i < 4; i++) {
      candidates.push(path.join(dir, "properties.json"), path.join(dir, "Resources", "properties.json"));
      dir = path.dirname(dir);
    }
  }
  if (engine === "camouwolf") {
    const pkg = path.dirname(require_.resolve("camoucore/package.json"));
    candidates.push(path.join(pkg, "dist", "camouwolf", "src", "data-files", "data", "properties.json"));
  }
  for (const file of candidates) {
    try {
      const list = JSON.parse(fs.readFileSync(file, "utf8")) as { property: string; type: string; removed?: string }[];
      return list.filter((x) => !x.removed).map((x) => ({ property: x.property, type: x.type }));
    } catch {
      /* next */
    }
  }
  return [];
}

export interface CheckParams {
  engine?: unknown;
  dir?: unknown;
  /** The profile's OS setting: auto or one OS. */
  os?: unknown;
  /** Set by hand (null when taken from the IP). */
  locale?: unknown;
  timezone?: unknown;
  /** Proxy URL (scheme://user:pass@host:port), to find the exit IP. */
  proxy?: unknown;
  /** Look the IP up (network); off for a quick check. */
  lookup?: unknown;
}

export interface Issue {
  level: "error" | "warn" | "info";
  code: string;
  params?: Record<string, string | number>;
}

/** Minutes east of UTC for a zone, now. */
function offsetOf(zone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(new Date());
    const name = parts.find((x) => x.type === "timeZoneName")?.value ?? "";
    const m = /GMT(?:([+-])(\d{2}):?(\d{2})?)?/.exec(name);
    if (!m) return null;
    if (!m[1]) return 0;
    return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
  } catch {
    return null;
  }
}

/** Does the fingerprint agree with itself, the engine, the system and the IP? */
export async function check(p: CheckParams): Promise<{ issues: Issue[]; ip: Record<string, unknown> | null }> {
  const engine = String(p.engine);
  const issues: Issue[] = [];
  const dir = targetDir(p.dir);
  const file = path.join(dir, "fingerprint.json");
  if (!fs.existsSync(file)) return { issues: [{ level: "error", code: "no_fingerprint" }], ip: null };
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, any>;
  const sum = summarize(engine, record, 0);

  const wantBrowser = engine === "camouwolf" ? "chrome" : "firefox";
  const ua = sum.userAgent.toLowerCase();
  const isFirefox = ua.includes("firefox/");
  if ((wantBrowser === "firefox") !== isFirefox) issues.push({ level: "error", code: "engine_mismatch" });
  if (!osTargets()[engine]?.includes(sum.os)) issues.push({ level: "error", code: "os_not_allowed", params: { os: sum.os } });
  if (typeof p.os === "string" && p.os !== "auto" && p.os !== sum.os) issues.push({ level: "warn", code: "os_mismatch", params: { want: p.os, has: sum.os } });

  const locale = typeof p.locale === "string" && p.locale ? p.locale.split(",")[0].trim() : null;
  if (locale && sum.languages.length && sum.languages[0].split("-")[0].toLowerCase() !== locale.split("-")[0].toLowerCase()) {
    // camoucore rewrites navigator.languages from the locale at launch; this
    // only matters for voices and fonts drawn for the old language.
    issues.push({ level: "info", code: "language_redrawn", params: { has: sum.languages[0], want: locale } });
  }
  const zone = typeof p.timezone === "string" && p.timezone ? p.timezone : null;
  if (zone && offsetOf(zone) === null) issues.push({ level: "error", code: "bad_timezone", params: { zone } });

  let ip: Record<string, unknown> | null = null;
  if (p.lookup === true) {
    let address: string | null = null;
    try {
      const { hopOf } = await import("./tunnels.js");
      const upstream = p.proxy ? hopOf(p.proxy) : null;
      if (p.proxy && !upstream) throw new Error("the proxy is not valid");
      if (upstream) {
        const { check } = await import("./proxycheck.js");
        const r = await check({ proxy: upstream, lookup: false, udp: false });
        if (!r.ok) throw new Error(r.error ?? "the proxy did not answer");
        address = r.ip;
      } else {
        const { publicIP } = await import("camoucore/ip.js");
        address = await publicIP(undefined);
      }
    } catch (e) {
      issues.push({ level: "error", code: p.proxy ? "proxy_failed" : "offline", params: { message: e instanceof Error ? e.message : String(e) } });
    }
    if (address) {
      try {
        const { lookup } = await import("./geoip.js");
        ip = await lookup({ ip: address });
        const ipZone = String(ip.timezone ?? "");
        if (zone && ipZone && offsetOf(zone) !== offsetOf(ipZone)) {
          issues.push({ level: "warn", code: "timezone_vs_ip", params: { zone, ipZone } });
        }
        const region = typeof ip.region === "string" ? ip.region : null;
        if (locale && region && !locale.toUpperCase().endsWith(`-${region.toUpperCase()}`)) {
          issues.push({ level: "info", code: "locale_vs_ip", params: { locale, region } });
        }
      } catch (e) {
        ip = { ip: address };
        if ((e as { code?: string }).code === "not_installed") issues.push({ level: "warn", code: "geoip_missing" });
      }
    }
  }
  return { issues, ip };
}
