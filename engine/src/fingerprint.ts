/**
 * Fingerprints for profiles. A profile keeps the whole fpgen record it was
 * given (fingerprint.json in its folder, a few hundred KB) and launches with
 * it every time, so it looks like the same machine on every visit. The app
 * keeps only the summary this returns.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureModel } from "fpgen-js";
import * as catFp from "camoucore/camoucat/fingerprints.js";
import * as wolfFp from "camoucore/camouwolf/fingerprints.js";
import * as wolfUtils from "camoucore/camouwolf/utils.js";
import { createRequire } from "node:module";
import { DATA_DIR } from "./config.js";
import { RpcError } from "./errors.js";

const require_ = createRequire(import.meta.url);

export type TargetOs = "windows" | "macos" | "linux";
const ALL_OS: readonly TargetOs[] = ["windows", "macos", "linux"];

function hostKey(): "win" | "mac" | "lin" {
  if (process.platform === "win32") return "win";
  if (process.platform === "darwin") return "mac";
  return "lin";
}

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

export interface GenerateParams {
  engine?: unknown;
  /** One OS, a list to pick from, or empty for any this engine can claim. */
  os?: unknown;
  locale?: unknown;
  screen?: unknown;
  cpu?: unknown;
  /** Camouwolf: the exact core count to claim. */
  cores?: unknown;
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

/** Marks a record that is a real-device preset rather than an fpgen draw. */
const PRESET_KEY = "$preset";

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

function localeOf(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value) ? value : "en-US";
}

function osOfRecord(fp: Record<string, any>): TargetOs {
  const s = String(fp.os ?? fp.navigator?.platform ?? "").toLowerCase();
  if (s.includes("win")) return "windows";
  if (s.includes("mac")) return "macos";
  return "linux";
}

export function summarize(engine: string, fp: Record<string, any>, size: number): FingerprintSummary {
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

/** The real-device presets bundled with Camoucat (Firefox 150+). */
function presetBundle(): Record<string, Record<string, any>[]> {
  const bundle = catFp.loadPresets(150) as { presets?: Record<string, Record<string, any>[]> } | null;
  return bundle?.presets ?? {};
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
export function carryOver(fresh: Record<string, any>, old: Record<string, any>, keep: string[]): string[] {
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

/** The folder must sit inside the app's data dir: the app names it, but a
 * bad path should not let the engine write anywhere else. */
function targetDir(value: unknown): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new RpcError("dir must be an absolute path", "bad_request");
  const resolved = path.resolve(value);
  const root = path.resolve(DATA_DIR);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new RpcError("dir is outside the data folder", "bad_request");
  return resolved;
}

export async function draw(
  engine: string,
  osList: TargetOs[],
  locale: string,
  screen: ScreenBounds | null,
  cpu: Record<string, string> | null,
  cores: number | null = null,
) {
  await ensureModel();
  if (engine === "camouwolf") {
    const s = screen ? new wolfFp.Screen(screen) : null;
    return (await wolfUtils.drawFingerprint(osList, s, null, null, locale, cpu, null, null, cores)) as Record<string, any>;
  }
  const s = screen ? new catFp.Screen(screen) : null;
  return catFp.generateFingerprint({ os: osList, screen: s }) as Record<string, any>;
}

export async function generate(p: GenerateParams): Promise<FingerprintSummary> {
  const engine = String(p.engine);
  if (engine !== "camouwolf" && engine !== "camoucat") throw new RpcError(`unknown engine: ${engine}`, "bad_request");
  const dir = p.dir === undefined ? null : targetDir(p.dir);
  const osList = pickOs(engine, p.os);
  const cores = typeof p.cores === "number" && Number.isInteger(p.cores) && p.cores > 0 && p.cores <= 128 ? p.cores : null;
  let fp: Record<string, any>;
  try {
    if (p.source === "preset") {
      if (engine !== "camoucat") throw new RpcError("device presets are Camoucat only", "bad_request");
      fp = { [PRESET_KEY]: pickPreset(osList, p.preset) };
    } else {
      fp = await draw(engine, osList, localeOf(p.locale), screenOf(p.screen), cpuOf(p.cpu), engine === "camouwolf" ? cores : null);
    }
    const keep = Array.isArray(p.keep) ? p.keep.map(String) : [];
    if (keep.length && dir) {
      const oldFile = path.join(dir, "fingerprint.json");
      if (fs.existsSync(oldFile)) carryOver(fp, JSON.parse(fs.readFileSync(oldFile, "utf8")), keep);
    }
  } catch (e) {
    if (e instanceof RpcError) throw e;
    throw new RpcError(`could not generate a fingerprint: ${e instanceof Error ? e.message : String(e)}`, "fingerprint");
  }
  const body = JSON.stringify(fp);
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "fingerprint.json");
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  return summarize(engine, fp, body.length);
}

/** Summary of a record already on disk (after an import, say). */
export function inspect(p: { engine: unknown; dir: unknown }): FingerprintSummary | null {
  const dir = targetDir(p.dir);
  const file = path.join(dir, "fingerprint.json");
  if (!fs.existsSync(file)) return null;
  const body = fs.readFileSync(file, "utf8");
  return summarize(String(p.engine), JSON.parse(body), body.length);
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
      const { upstreamOf } = await import("./relay.js");
      const upstream = p.proxy ? upstreamOf(p.proxy) : null;
      if (p.proxy && !upstream) throw new Error("the proxy is not valid");
      if (upstream) {
        const { check } = await import("./proxycheck.js");
        const r = await check({ proxy: upstream, lookup: false });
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
