/**
 * Network helpers the app runs beside the browsers (F2): Xray-core for
 * V2Ray-family links and WireGuard, wireproxy-awg for AmneziaWG. Each is
 * downloaded from its project's GitHub releases for this OS and CPU, checked
 * against the SHA-256 the release publishes, and kept in DATA_DIR/tools.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { DATA_DIR, TMP_DIR } from "./config.js";
import { downloadToFile, fetchText, fetchTextChecked } from "./download.js";
import { RpcError } from "./errors.js";
import { log, notify } from "./rpc.js";
import { extractZip, flattenSingleRoot, safeJoin } from "./unzip.js";

export type ToolId = "xray" | "wireproxy";

interface ToolDef {
  id: ToolId;
  title: string;
  repo: string;
  /** The release asset for this machine, or null when there is none. */
  asset: () => string | null;
  /** Where the asset's SHA-256 is published, and how to read it. */
  checksum: (tag: string, asset: string) => { url: string; read: (text: string) => string | null };
  binary: string;
}

const WIN = process.platform === "win32";
const ARM = process.arch === "arm64";

const TOOLS: Record<ToolId, ToolDef> = {
  xray: {
    id: "xray",
    title: "Xray-core",
    repo: "XTLS/Xray-core",
    asset: () => {
      const os = { linux: "linux", win32: "windows", darwin: "macos" }[process.platform as string];
      const arch = { x64: "64", arm64: "arm64-v8a" }[process.arch as string];
      return os && arch ? `Xray-${os}-${arch}.zip` : null;
    },
    checksum: (tag, asset) => ({
      url: `https://github.com/XTLS/Xray-core/releases/download/${tag}/${asset}.dgst`,
      read: (t) => /^SHA2-256=\s*([0-9a-f]{64})/im.exec(t)?.[1] ?? null,
    }),
    binary: WIN ? "xray.exe" : "xray",
  },
  wireproxy: {
    id: "wireproxy",
    title: "wireproxy-awg",
    repo: "artem-russkikh/wireproxy-awg",
    asset: () => {
      const os = { linux: "linux", win32: "windows", darwin: "darwin" }[process.platform as string];
      // No Windows arm64 build: the amd64 one runs under emulation there.
      const arch = ARM && !WIN ? "arm64" : process.arch === "x64" || (ARM && WIN) ? "amd64" : null;
      return os && arch ? `wireproxy_${os}_${arch}.tar.gz` : null;
    },
    checksum: (tag, asset) => ({
      url: `https://github.com/artem-russkikh/wireproxy-awg/releases/download/${tag}/checksums.txt`,
      read: (t) => t.split("\n").map((l) => l.trim().split(/\s+/)).find((f) => f[1] === asset)?.[0]?.toLowerCase() ?? null,
    }),
    binary: WIN ? "wireproxy.exe" : "wireproxy",
  },
};

export const TOOLS_DIR = path.join(DATA_DIR, "tools");

interface Manifest {
  version: string;
  asset: string;
  sha256: string;
  installedAt: string;
}

export function toolId(id: unknown): ToolId {
  if (id !== "xray" && id !== "wireproxy") throw new RpcError(`unknown tool: ${String(id)}`, "bad_request");
  return id;
}

function toolDef(id: unknown): ToolDef {
  return TOOLS[toolId(id)];
}

function manifestOf(def: ToolDef): Manifest | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(TOOLS_DIR, def.id, "tool.json"), "utf8")) as Manifest;
    return fs.existsSync(path.join(TOOLS_DIR, def.id, def.binary)) ? m : null;
  } catch {
    return null;
  }
}

export function binaryOf(id: ToolId): string | null {
  const def = TOOLS[id];
  return manifestOf(def) ? path.join(TOOLS_DIR, id, def.binary) : null;
}

const latestCache = new Map<ToolId, { at: number; tag: string }>();

async function latestTag(def: ToolDef): Promise<string> {
  const c = latestCache.get(def.id);
  if (c && Date.now() - c.at < 30 * 60_000) return c.tag;
  let text: string;
  try {
    text = await fetchTextChecked(`https://api.github.com/repos/${def.repo}/releases/latest`);
  } catch (e) {
    // GitHub's own answer (a rate limit, an outage) says what to do about it.
    throw new RpcError(`could not ask GitHub for the latest ${def.title} release: ${e instanceof Error ? e.message : String(e)}`, "network");
  }
  let tag: string | undefined;
  try {
    tag = (JSON.parse(text) as { tag_name?: string }).tag_name;
  } catch {
    tag = undefined;
  }
  if (!tag || !/^[\w.-]+$/.test(tag)) throw new RpcError(`could not read the latest ${def.title} release`, "network");
  latestCache.set(def.id, { at: Date.now(), tag });
  return tag;
}

export async function status(p: { check?: unknown } = {}) {
  const out = [];
  for (const def of Object.values(TOOLS)) {
    const m = manifestOf(def);
    let latest: string | null = null;
    // A check that failed says so: without it the row reads as up to date.
    let checkError: string | null = null;
    if (p.check === true) {
      try {
        latest = await latestTag(def);
      } catch (e) {
        checkError = e instanceof Error ? e.message : String(e);
      }
    }
    out.push({
      id: def.id,
      title: def.title,
      repo: def.repo,
      supported: def.asset() !== null,
      installed: m?.version ?? null,
      installedAt: m?.installedAt ?? null,
      latest,
      checkError,
      busy: installing.has(def.id),
    });
  }
  return out;
}

/** Extracts a .tar.gz (regular files and folders only; links are skipped). */
export function extractTarGz(file: string, dest: string) {
  const data = gunzipSync(fs.readFileSync(file));
  let off = 0;
  let longName: string | null = null;
  while (off + 512 <= data.length) {
    const h = data.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const field = (a: number, n: number) => h.subarray(a, a + n).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = field(345, 155);
    let name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = null;
    const body = data.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    name = name.replace(/^\.\//, "");
    if (!name || type === "x" || type === "g") continue;
    const target = safeJoin(dest, name);
    if (type === "5") fs.mkdirSync(target, { recursive: true });
    else if (type === "0") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body);
    }
  }
}

const installing = new Map<ToolId, Promise<{ tool: ToolId; version: string }>>();

/** Downloads the latest release (or reinstalls it); progress goes out as "tool-progress" events. */
export function install(p: { tool?: unknown }) {
  const def = toolDef(p.tool);
  const now = installing.get(def.id);
  if (now) return now;
  const job = runInstall(def).finally(() => installing.delete(def.id));
  installing.set(def.id, job);
  return job;
}

async function runInstall(def: ToolDef) {
  const asset = def.asset();
  if (!asset) throw new RpcError(`${def.title} has no build for this system`, "unsupported");
  const tmp = fs.mkdtempSync(path.join(TMP_DIR, `tool-${def.id}-`));
  const finalDir = path.join(TOOLS_DIR, def.id);
  const staging = `${finalDir}.staging`;
  const send = (x: Record<string, unknown>) => notify({ type: "tool-progress", tool: def.id, ...x });
  try {
    const tag = await latestTag(def);
    const url = `https://github.com/${def.repo}/releases/download/${tag}/${asset}`;
    const archive = path.join(tmp, asset);
    const ctl = new AbortController();
    const got = await downloadToFile(url, archive, ctl.signal, (x) => send({ phase: "download", ...x }));
    send({ phase: "verify" });
    const sum = def.checksum(tag, asset);
    const text = await fetchText(sum.url);
    const expected = text ? sum.read(text) : null;
    if (!expected) throw new RpcError(`${def.title} ${tag}: the release publishes no SHA-256 for ${asset}`, "checksum");
    if (expected !== got.sha256) throw new RpcError(`checksum mismatch for ${asset}`, "checksum");
    send({ phase: "extract" });
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    if (asset.endsWith(".zip")) await extractZip(archive, staging, ctl.signal, () => undefined);
    else extractTarGz(archive, staging);
    flattenSingleRoot(staging);
    const bin = path.join(staging, def.binary);
    if (!fs.existsSync(bin)) throw new RpcError(`${def.binary} is not in ${asset}`, "bad_archive");
    if (!WIN) fs.chmodSync(bin, 0o755);
    const manifest: Manifest = { version: tag, asset, sha256: got.sha256, installedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(staging, "tool.json"), JSON.stringify(manifest));
    fs.rmSync(finalDir, { recursive: true, force: true });
    fs.renameSync(staging, finalDir);
    send({ phase: "done", version: tag });
    log("info", `${def.title} ${tag} installed`);
    return { tool: def.id, version: tag };
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    send({ phase: "error", error: e instanceof Error ? e.message : String(e) });
    throw e;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function remove(p: { tool?: unknown }) {
  const def = toolDef(p.tool);
  fs.rmSync(path.join(TOOLS_DIR, def.id), { recursive: true, force: true });
  return { removed: true };
}

/** The tool's binary, installed now if it is missing (the user asked for what needs it). */
export async function ensure(id: ToolId): Promise<string> {
  const have = binaryOf(id);
  if (have) return have;
  log("info", `${TOOLS[id].title} is needed and not installed: downloading it`);
  await install({ tool: id });
  const bin = binaryOf(id);
  if (!bin) throw new RpcError(`${TOOLS[id].title} could not be installed`, "tool_missing");
  return bin;
}
