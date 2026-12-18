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
import { DATA_DIR } from "./config.js";
import { RpcError } from "./errors.js";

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
  /** Where to write the record: a folder inside the data dir. */
  dir?: unknown;
}

export interface FingerprintSummary {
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

/** The folder must sit inside the app's data dir: the app names it, but a
 * bad path should not let the engine write anywhere else. */
function targetDir(value: unknown): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new RpcError("dir must be an absolute path", "bad_request");
  const resolved = path.resolve(value);
  const root = path.resolve(DATA_DIR);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new RpcError("dir is outside the data folder", "bad_request");
  return resolved;
}

export async function draw(engine: string, osList: TargetOs[], locale: string, screen: ScreenBounds | null, cpu: Record<string, string> | null) {
  await ensureModel();
  if (engine === "camouwolf") {
    const s = screen ? new wolfFp.Screen(screen) : null;
    return (await wolfUtils.drawFingerprint(osList, s, null, null, locale, cpu)) as Record<string, any>;
  }
  const s = screen ? new catFp.Screen(screen) : null;
  return catFp.generateFingerprint({ os: osList, screen: s }) as Record<string, any>;
}

export async function generate(p: GenerateParams): Promise<FingerprintSummary> {
  const engine = String(p.engine);
  if (engine !== "camouwolf" && engine !== "camoucat") throw new RpcError(`unknown engine: ${engine}`, "bad_request");
  const dir = p.dir === undefined ? null : targetDir(p.dir);
  const osList = pickOs(engine, p.os);
  let fp: Record<string, any>;
  try {
    fp = await draw(engine, osList, localeOf(p.locale), screenOf(p.screen), cpuOf(p.cpu));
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
