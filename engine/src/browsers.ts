/**
 * Browser builds: list what the release feeds offer, install into the app's
 * own folder, verify, repair and remove.
 *
 * Layout: <BROWSERS_DIR>/<engine>/<version>-<build>/ holds the unpacked build,
 * camoucore's version.json, and our .camou-install.json manifest.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as cat from "camoucore/camoucat/pkgman.js";
import * as wolf from "camoucore/camouwolf/pkgman.js";
import { BROWSERS_DIR, CACHE_DIR, TMP_DIR } from "./config.js";
import { downloadToFile, fetchText } from "./download.js";
import { log, notify, RpcError } from "./rpc.js";
import { extractZip, flattenSingleRoot } from "./unzip.js";

export type EngineId = "camouwolf" | "camoucat";

type PkgModule = typeof wolf;

interface EngineDef {
  id: EngineId;
  title: string;
  core: "chromium" | "firefox";
  pkg: PkgModule;
}

export const ENGINES: Record<EngineId, EngineDef> = {
  camouwolf: { id: "camouwolf", title: "Camouwolf", core: "chromium", pkg: wolf },
  camoucat: { id: "camoucat", title: "Camoucat", core: "firefox", pkg: cat as unknown as PkgModule },
};

const MANIFEST = ".camou-install.json";
const LIST_TTL_MS = 10 * 60 * 1000;

export function engineDef(id: unknown): EngineDef {
  if (id !== "camouwolf" && id !== "camoucat") throw new RpcError(`unknown engine: ${String(id)}`, "bad_request");
  return ENGINES[id];
}

/* ------------------------------------------------------------ platform */

export interface EngineInfo {
  id: EngineId;
  title: string;
  core: "chromium" | "firefox";
  os: string;
  arch: string;
  supported: boolean;
  repo: string;
}

export function engineInfo(def: EngineDef): EngineInfo {
  const config = def.pkg.RepoConfig.getDefault();
  const os = config.getOsName();
  let arch = "";
  let supported = false;
  try {
    arch = config.getArch();
    supported = true;
  } catch {
    supported = false;
  }
  return { id: def.id, title: def.title, core: def.core, os, arch, supported, repo: config.repo };
}

/* ------------------------------------------------------------ available */

export interface Available {
  id: string;
  version: string;
  build: string;
  prerelease: boolean;
  size: number | null;
  date: string | null;
  sha256: string | null;
  url: string;
  interface: number;
}

type AvailableVersion = Awaited<ReturnType<PkgModule["listAvailableVersions"]>>[number];

const listCache = new Map<EngineId, { at: number; items: AvailableVersion[] }>();

function toAvailable(v: AvailableVersion): Available {
  return {
    id: v.version.fullString,
    version: v.version.version ?? "",
    build: v.version.build,
    prerelease: v.isPrerelease,
    size: v.assetSize ?? null,
    date: v.assetCreatedAt ?? v.assetUpdatedAt ?? null,
    sha256: v.sha256 ?? null,
    url: v.url,
    interface: v.interface,
  };
}

function diskCacheFile(engine: EngineId): string {
  return path.join(CACHE_DIR, `available-${engine}.json`);
}

/** Every build this camoucore can drive, newest first. Prereleases included; the UI filters. */
async function fetchAvailable(def: EngineDef, refresh: boolean): Promise<{ items: AvailableVersion[]; stale: boolean }> {
  const cached = listCache.get(def.id);
  if (!refresh && cached && Date.now() - cached.at < LIST_TTL_MS) return { items: cached.items, stale: false };
  try {
    // camoucore's asset pattern also matches the ".zip.sha256" sidecar; keep the archives.
    const items = (await def.pkg.listAvailableVersions(undefined, true)).filter((v) => v.url.toLowerCase().endsWith(".zip"));
    listCache.set(def.id, { at: Date.now(), items });
    fs.writeFileSync(diskCacheFile(def.id), JSON.stringify({ at: new Date().toISOString(), items: items.map(toAvailable) }));
    return { items, stale: false };
  } catch (e) {
    if (cached) return { items: cached.items, stale: true };
    throw e;
  }
}

export async function listAvailable(params: { engine: unknown; refresh?: unknown }) {
  const def = engineDef(params.engine);
  try {
    const { items, stale } = await fetchAvailable(def, params.refresh === true);
    return { engine: def.id, stale, checkedAt: new Date(listCache.get(def.id)?.at ?? Date.now()).toISOString(), versions: items.map(toAvailable) };
  } catch (e) {
    // Offline: show the last list we saw, marked stale.
    try {
      const saved = JSON.parse(fs.readFileSync(diskCacheFile(def.id), "utf8")) as { at: string; items: Available[] };
      return { engine: def.id, stale: true, checkedAt: saved.at, versions: saved.items, error: e instanceof Error ? e.message : String(e) };
    } catch {
      throw new RpcError(`cannot list ${def.title} releases: ${e instanceof Error ? e.message : String(e)}`, "network");
    }
  }
}

/* ------------------------------------------------------------ installed */

interface Manifest {
  engine: EngineId;
  id: string;
  version: string;
  build: string;
  prerelease: boolean;
  interface: number;
  executable: string;
  sha256: string;
  verified: boolean;
  installedAt: string;
  releaseDate: string | null;
  files: [string, number][];
}

export interface Installed {
  engine: EngineId;
  id: string;
  version: string;
  build: string;
  prerelease: boolean;
  interface: number;
  path: string;
  executable: string;
  size: number;
  installedAt: string;
  releaseDate: string | null;
  sha256: string;
  verified: boolean;
  healthy: boolean;
}

function engineDir(engine: EngineId): string {
  const dir = path.join(BROWSERS_DIR, engine);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safeId(id: unknown): string {
  if (typeof id !== "string" || !/^[0-9A-Za-z._-]+$/.test(id) || id.includes("..")) {
    throw new RpcError(`bad version id: ${String(id)}`, "bad_request");
  }
  return id;
}

function readManifest(dir: string): Manifest | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8")) as Manifest;
  } catch {
    return null;
  }
}

function toInstalled(dir: string, m: Manifest): Installed {
  const executable = path.join(dir, m.executable);
  return {
    engine: m.engine,
    id: m.id,
    version: m.version,
    build: m.build,
    prerelease: m.prerelease,
    interface: m.interface,
    path: dir,
    executable,
    size: m.files.reduce((sum, [, size]) => sum + size, 0),
    installedAt: m.installedAt,
    releaseDate: m.releaseDate,
    sha256: m.sha256,
    verified: m.verified,
    healthy: fs.existsSync(executable),
  };
}

export function listInstalled(params: { engine?: unknown } = {}): Installed[] {
  const engines = params.engine ? [engineDef(params.engine).id] : (Object.keys(ENGINES) as EngineId[]);
  const out: Installed[] = [];
  for (const engine of engines) {
    const root = engineDir(engine);
    for (const name of fs.readdirSync(root)) {
      if (name.startsWith(".")) continue;
      const dir = path.join(root, name);
      const m = readManifest(dir);
      if (m) out.push(toInstalled(dir, m));
    }
  }
  // Newest first, by the engine's own version order.
  return out.sort((a, b) => {
    if (a.engine !== b.engine) return a.engine.localeCompare(b.engine);
    const pkg = ENGINES[a.engine].pkg;
    return new pkg.Version(b.build, b.version).compare(new pkg.Version(a.build, a.version));
  });
}

function walk(root: string, rel = ""): [string, number][] {
  const out: [string, number][] = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const relPath = rel ? path.join(rel, entry.name) : entry.name;
    if (!rel && entry.name === MANIFEST) continue;
    if (entry.isDirectory()) out.push(...walk(root, relPath));
    else if (entry.isFile()) out.push([relPath.split(path.sep).join("/"), fs.statSync(path.join(root, relPath)).size]);
  }
  return out;
}

/* ------------------------------------------------------------ install */

interface Job {
  id: string;
  engine: EngineId;
  versionId: string;
  controller: AbortController;
  phase: string;
}

const jobs = new Map<string, Job>();

function progress(job: Job, extra: Record<string, unknown>) {
  notify({ type: "browser-job", jobId: job.id, engine: job.engine, versionId: job.versionId, phase: job.phase, ...extra });
}

export function listJobs() {
  return [...jobs.values()].map((j) => ({ jobId: j.id, engine: j.engine, versionId: j.versionId, phase: j.phase }));
}

export async function install(params: { engine: unknown; id?: unknown; prerelease?: unknown; replace?: unknown }) {
  const def = engineDef(params.engine);
  const { items } = await fetchAvailable(def, false);
  let chosen: AvailableVersion | undefined;
  if (params.id !== undefined && params.id !== null && params.id !== "") {
    const wanted = safeId(params.id);
    chosen = items.find((v) => v.version.fullString === wanted);
    if (!chosen) {
      const fresh = await fetchAvailable(def, true);
      chosen = fresh.items.find((v) => v.version.fullString === wanted);
    }
    if (!chosen) throw new RpcError(`${def.title} ${wanted} is not offered for this system`, "not_found");
  } else {
    chosen = items.find((v) => params.prerelease === true || !v.isPrerelease);
    if (!chosen) throw new RpcError(`no ${def.title} release for this system`, "not_found");
  }
  const versionId = chosen.version.fullString;
  const finalDir = path.join(engineDir(def.id), versionId);
  if (readManifest(finalDir) && params.replace !== true) {
    throw new RpcError(`${def.title} ${versionId} is already installed`, "exists");
  }
  for (const j of jobs.values()) {
    if (j.engine === def.id && j.versionId === versionId) return { jobId: j.id, versionId, alreadyRunning: true };
  }
  const job: Job = { id: randomUUID(), engine: def.id, versionId, controller: new AbortController(), phase: "download" };
  jobs.set(job.id, job);
  void runInstall(def, chosen, finalDir, job);
  return { jobId: job.id, versionId, alreadyRunning: false };
}

async function runInstall(def: EngineDef, chosen: AvailableVersion, finalDir: string, job: Job) {
  const tmp = fs.mkdtempSync(path.join(TMP_DIR, `install-${def.id}-`));
  const staging = path.join(engineDir(def.id), `.staging-${job.versionId}-${job.id.slice(0, 8)}`);
  try {
    progress(job, { downloaded: 0, total: chosen.assetSize ?? 0, speed: 0 });
    const zip = path.join(tmp, "browser.zip");
    const got = await downloadToFile(chosen.url, zip, job.controller.signal, (p) => progress(job, { ...p }));

    job.phase = "verify";
    progress(job, {});
    let expected = chosen.sha256?.toLowerCase() ?? null;
    if (!expected) {
      const side = await fetchText(`${chosen.url}.sha256`, job.controller.signal);
      expected = side?.trim().split(/\s+/)[0]?.toLowerCase() ?? null;
      if (expected && !/^[0-9a-f]{64}$/.test(expected)) expected = null;
    }
    if (expected && expected !== got.sha256) {
      throw new RpcError(`checksum mismatch: expected ${expected.slice(0, 12)}…, got ${got.sha256.slice(0, 12)}…`, "checksum");
    }
    if (!expected) log("warn", `${def.title} ${job.versionId}: the release publishes no SHA-256; installed unverified`);
    if (job.controller.signal.aborted) throw new RpcError("download cancelled", "cancelled");

    job.phase = "extract";
    progress(job, {});
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    await extractZip(zip, staging, job.controller.signal, (p) => progress(job, { ...p }));
    flattenSingleRoot(staging);
    fs.writeFileSync(path.join(staging, "version.json"), JSON.stringify(chosen.toMetadata()));
    def.pkg.makeExecutable(staging);
    const executable = def.pkg.PKGMAN.launchPath(staging);

    const manifest: Manifest = {
      engine: def.id,
      id: job.versionId,
      version: chosen.version.version ?? "",
      build: chosen.version.build,
      prerelease: chosen.isPrerelease,
      interface: chosen.interface,
      executable: path.relative(staging, executable),
      sha256: got.sha256,
      verified: expected !== null,
      installedAt: new Date().toISOString(),
      releaseDate: chosen.assetCreatedAt ?? chosen.assetUpdatedAt ?? null,
      files: walk(staging),
    };
    fs.writeFileSync(path.join(staging, MANIFEST), JSON.stringify(manifest));

    // Swap in: the old copy (a repair) moves aside before the new one moves in.
    if (fs.existsSync(finalDir)) {
      const old = `${finalDir}.old-${Date.now()}`;
      fs.renameSync(finalDir, old);
      fs.rmSync(old, { recursive: true, force: true });
    }
    fs.renameSync(staging, finalDir);

    job.phase = "done";
    progress(job, { installed: toInstalled(finalDir, manifest) });
    log("info", `${def.title} ${job.versionId} installed (${(got.size / 1048576).toFixed(0)} MB)`);
    if (job.engine === "camouwolf") void ensureWolfAddons();
  } catch (e) {
    const code = e instanceof RpcError ? e.code : "error";
    job.phase = code === "cancelled" ? "cancelled" : "error";
    progress(job, { error: e instanceof Error ? e.message : String(e), code });
    if (code !== "cancelled") log("warn", `${def.title} ${job.versionId} install failed: ${e instanceof Error ? e.message : String(e)}`);
    fs.rmSync(staging, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    jobs.delete(job.id);
  }
}

export function cancel(params: { jobId: unknown }) {
  const job = jobs.get(String(params.jobId));
  if (!job) return { cancelled: false };
  job.controller.abort();
  return { cancelled: true };
}

export function remove(params: { engine: unknown; id: unknown }) {
  const def = engineDef(params.engine);
  const id = safeId(params.id);
  for (const j of jobs.values()) {
    if (j.engine === def.id && j.versionId === id) throw new RpcError("this version is being installed", "busy");
  }
  const dir = path.join(engineDir(def.id), id);
  if (!readManifest(dir)) throw new RpcError(`${def.title} ${id} is not installed`, "not_found");
  fs.rmSync(dir, { recursive: true, force: true });
  log("info", `${def.title} ${id} removed`);
  return { removed: true };
}

/** Compare the files on disk with the manifest written at install. */
export function verify(params: { engine: unknown; id: unknown }) {
  const def = engineDef(params.engine);
  const dir = path.join(engineDir(def.id), safeId(params.id));
  const m = readManifest(dir);
  if (!m) throw new RpcError(`${def.title} ${String(params.id)} is not installed`, "not_found");
  const missing: string[] = [];
  const changed: string[] = [];
  for (const [rel, size] of m.files) {
    const file = path.join(dir, rel);
    try {
      if (fs.statSync(file).size !== size) changed.push(rel);
    } catch {
      missing.push(rel);
    }
  }
  const executableOk = fs.existsSync(path.join(dir, m.executable));
  return {
    ok: missing.length === 0 && changed.length === 0 && executableOk,
    checked: m.files.length,
    missing: missing.slice(0, 50),
    changed: changed.slice(0, 50),
    missingCount: missing.length,
    changedCount: changed.length,
    executableOk,
  };
}

/** Per engine: the newest offered build and whether it is newer than every installed one. */
export async function checkUpdates(params: { includePrerelease?: unknown }) {
  const includePre = params.includePrerelease === true;
  const installed = listInstalled();
  const out = [];
  for (const def of Object.values(ENGINES)) {
    const info = engineInfo(def);
    if (!info.supported) {
      out.push({ engine: def.id, supported: false, latest: null, newestInstalled: null, updateAvailable: false });
      continue;
    }
    try {
      const { items } = await fetchAvailable(def, true);
      const latest = items.find((v) => includePre || !v.isPrerelease) ?? null;
      const mine = installed.filter((i) => i.engine === def.id);
      const newest = mine[0] ?? null;
      // Only an engine the user has counts: a missing one is not "out of date".
      const updateAvailable =
        latest !== null &&
        newest !== null &&
        latest.version.compare(new def.pkg.Version(newest.build, newest.version)) > 0 &&
        !mine.some((i) => i.id === latest.version.fullString);
      out.push({ engine: def.id, supported: true, latest: latest && toAvailable(latest), newestInstalled: newest?.id ?? null, updateAvailable });
    } catch (e) {
      out.push({ engine: def.id, supported: true, latest: null, newestInstalled: null, updateAvailable: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/** Remove leftovers of interrupted installs. */
export function cleanupStaging() {
  for (const engine of Object.keys(ENGINES) as EngineId[]) {
    const root = engineDir(engine);
    for (const name of fs.readdirSync(root)) {
      if (name.startsWith(".staging-") || name.includes(".old-")) {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
      }
    }
  }
  for (const name of fs.readdirSync(TMP_DIR)) {
    if (name.startsWith("install-")) fs.rmSync(path.join(TMP_DIR, name), { recursive: true, force: true });
  }
}

/** Camouwolf's default addons (uBlock Origin) live outside the build: fetch
 * the pinned, checksummed release once. Camoucat ships its own. */
export async function ensureWolfAddons(): Promise<void> {
  try {
    const addons = await import("camoucore/camouwolf/addons.js");
    if (Object.keys(addons.DefaultAddons).every((a) => addons.isInstalled(a as keyof typeof addons.DefaultAddons))) return;
    const paths = await addons.fetchDefaultAddons(false);
    log("info", `Camouwolf default addons ready: ${paths.map((p) => path.basename(p)).join(", ")}`);
  } catch (e) {
    log("warn", `could not fetch Camouwolf's default addons: ${e instanceof Error ? e.message : String(e)}`);
  }
}
