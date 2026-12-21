#!/usr/bin/env node
// Readies the engine for an app bundle (tauri.release.conf.json runs it):
//   src-tauri/resources/engine/   dist/ (engine in a few files), package.json,
//                                 node_modules/ (only the packages that find
//                                 their own files at run time, and theirs)
//   src-tauri/binaries/camou-node-<target triple>[.exe]
//                                 Node.js for the target, checked against the
//                                 release's SHASUMS256.txt.
// The target is TAURI_ENV_TARGET_TRIPLE (set by `tauri build`), --target, or
// this machine. CAMOU_NODE_CACHE moves the download cache. On macOS, with
// APPLE_SIGNING_IDENTITY set, the native files among the resources are signed
// here: Tauri signs the app and camou-node but not resources, and
// notarization refuses an unsigned Mach-O anywhere in the bundle.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

/** The Node.js shipped with the app (LTS; the engine needs 22.15 or newer). */
export const NODE_VERSION = "24.24.0";

/** Packages that read their own files at run time (package.json, data,
 *  native addons): shipped as files next to the bundle, not bundled. */
const EXTERNAL = ["camoucore", "playwright-core", "impit"];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const engine = path.join(root, "engine");
const out = path.join(root, "src-tauri", "resources", "engine");
const binaries = path.join(root, "src-tauri", "binaries");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** This machine's target triple: rustc's word, or Node's guess at it. */
function hostTriple() {
  for (const rustc of ["rustc", path.join(os.homedir(), ".cargo", "bin", "rustc")]) {
    try {
      const line = execFileSync(rustc, ["-vV"], { encoding: "utf8" }).split("\n").find((l) => l.startsWith("host:"));
      if (line) return line.slice(5).trim();
    } catch {
      // not this one
    }
  }
  const cpu = { x64: "x86_64", arm64: "aarch64" }[process.arch];
  const system = { linux: "unknown-linux-gnu", darwin: "apple-darwin", win32: "pc-windows-msvc" }[process.platform];
  if (!cpu || !system) throw new Error(`unknown host ${process.platform}-${process.arch}`);
  return `${cpu}-${system}`;
}

/** Rust target triple → Node's names for the platform and the CPU. */
function nodeTarget(triple) {
  const arch = triple.startsWith("x86_64") ? "x64" : triple.startsWith("aarch64") ? "arm64" : null;
  const platform = triple.includes("windows") ? "win" : triple.includes("apple-darwin") ? "darwin" : triple.includes("linux") ? "linux" : null;
  if (!arch || !platform) throw new Error(`no Node.js build for ${triple}`);
  if (platform === "linux" && triple.includes("musl")) throw new Error("musl Linux has no official Node.js build");
  return { platform, arch };
}

/* ------------------------------------------------------------------ engine */

function step(text) {
  console.log(`[bundle-engine] ${text}`);
}

async function bundle() {
  step("compiling the engine");
  execFileSync(process.execPath, [path.join(engine, "node_modules", "typescript", "bin", "tsc"), "-p", engine], { stdio: "inherit" });
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  step("bundling");
  await esbuild.build({
    entryPoints: [path.join(engine, "dist", "main.js")],
    outdir: path.join(out, "dist"),
    bundle: true,
    splitting: true, // the Anthropic SDK stays a chunk loaded on first use
    format: "esm",
    platform: "node",
    target: "node22",
    external: EXTERNAL.flatMap((p) => [p, `${p}/*`]),
    // Bundled CommonJS packages call require(): give the module one.
    banner: { js: 'import { createRequire as __camouRequire } from "node:module"; globalThis.require ??= __camouRequire(import.meta.url);' },
    minifySyntax: true,
    minifyWhitespace: true,
    keepNames: true,
    legalComments: "linked",
    logLevel: "warning",
  });
  const own = JSON.parse(fs.readFileSync(path.join(engine, "package.json"), "utf8"));
  fs.writeFileSync(path.join(out, "package.json"), JSON.stringify({ name: own.name, version: own.version, private: true, type: "module" }, null, 2) + "\n");
}

/* -------------------------------------------------------------- packages */

/** Where `name` resolves from `from` (a package folder), as Node would. */
function resolvePackage(name, from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    if (dir === engine || path.dirname(dir) === dir) return null;
  }
}

/** Files a running app never reads. */
function keep(file) {
  // Only by name: folders called doc or test hold code in some packages.
  return !/\.(d\.[cm]?ts|map|tsbuildinfo)$/.test(file);
}

/** Does a package (by its os, cpu and libc fields) run on the target?
 *  Native builds for other systems stay out: linuxdeploy would also fail on
 *  a musl build it cannot place. */
function fits(pkg, { platform, arch }) {
  const os = { win: "win32", darwin: "darwin", linux: "linux" }[platform];
  const ok = (list, value) => !Array.isArray(list) || list.length === 0 || (list.some((v) => !v.startsWith("!")) ? list.includes(value) : !list.includes(`!${value}`));
  return ok(pkg.os, os) && ok(pkg.cpu, arch) && (platform !== "linux" || ok(pkg.libc, "glibc"));
}

function copyPackages(target) {
  const seen = new Set();
  const queue = EXTERNAL.map((name) => ({ name, from: engine, optional: false }));
  while (queue.length) {
    const { name, from, optional } = queue.shift();
    const dir = resolvePackage(name, from);
    if (!dir) {
      // Optional ones (native builds for other systems) are often absent.
      if (optional) continue;
      throw new Error(`${name} is not installed (npm ci in engine/)`);
    }
    if (seen.has(dir)) continue;
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    if (!fits(pkg, target)) {
      if (optional) continue;
      throw new Error(`${name} does not run on ${target.platform}-${target.arch}`);
    }
    seen.add(dir);
    for (const dep of Object.keys(pkg.dependencies ?? {})) queue.push({ name: dep, from: dir, optional: false });
    for (const dep of Object.keys(pkg.optionalDependencies ?? {})) queue.push({ name: dep, from: dir, optional: true });
    for (const dep of Object.keys(pkg.peerDependencies ?? {})) queue.push({ name: dep, from: dir, optional: true });
  }
  for (const dir of seen) {
    const target = path.join(out, path.relative(engine, dir));
    fs.cpSync(dir, target, { recursive: true, dereference: true, filter: (src) => keep(path.relative(dir, src)) });
  }
  step(`${seen.size} packages shipped as files`);
}

/* ---------------------------------------------------------------- Node.js */

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function fetchNode(triple) {
  const { platform, arch } = nodeTarget(triple);
  const exe = platform === "win" ? ".exe" : "";
  const target = path.join(binaries, `camou-node-${triple}${exe}`);
  const base = `https://nodejs.org/dist/v${NODE_VERSION}`;
  // The Windows build is a single file; the others come in an archive.
  const file = platform === "win" ? `${platform}-${arch}/node.exe` : `node-v${NODE_VERSION}-${platform}-${arch}.tar.gz`;
  const cache = path.join(process.env.CAMOU_NODE_CACHE || path.join(os.homedir(), ".cache", "camou-manager-build", "node"), NODE_VERSION);
  const cached = path.join(cache, file.replace("/", "-"));

  step(`Node.js ${NODE_VERSION} for ${platform}-${arch}`);
  const sums = (await download(`${base}/SHASUMS256.txt`)).toString("utf8");
  const want = sums.split("\n").map((l) => l.trim().split(/\s+/)).find(([, name]) => name === file)?.[0];
  if (!want) throw new Error(`SHASUMS256.txt of Node.js ${NODE_VERSION} does not list ${file}`);
  let data = fs.existsSync(cached) ? fs.readFileSync(cached) : null;
  const sha = (b) => createHash("sha256").update(b).digest("hex");
  if (!data || sha(data) !== want) {
    data = await download(`${base}/${file}`);
    if (sha(data) !== want) throw new Error(`${file}: checksum does not match SHASUMS256.txt`);
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(cached, data);
  }

  fs.mkdirSync(binaries, { recursive: true });
  if (platform === "win") {
    fs.writeFileSync(target, data);
  } else {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "camou-node-"));
    try {
      const inner = `node-v${NODE_VERSION}-${platform}-${arch}/bin/node`;
      execFileSync("tar", ["-xzf", cached, "-C", tmp, inner]);
      fs.copyFileSync(path.join(tmp, inner), target);
      fs.chmodSync(target, 0o755);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  // Node's own license goes with it.
  fs.mkdirSync(path.join(out, "node"), { recursive: true });
  const license = await download(`${base}/LICENSE`).catch(() => null);
  if (license) fs.writeFileSync(path.join(out, "node", "LICENSE"), license);
  step(`→ ${path.relative(root, target)}`);
}

/* -------------------------------------------------------- macOS signing */

/** Mach-O files (thin or universal) start with one of these. */
const MACHO = new Set(["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca"]);

function machO(file) {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(8);
    if (fs.readSync(fd, head, 0, 8, 0) < 8 || !MACHO.has(head.toString("hex", 0, 4))) return false;
    // Java class files share the universal magic; there the next word is a
    // class file version (45 or more), here a count of architectures.
    return !head.toString("hex", 0, 4).startsWith("cafe") || head.readUInt32BE(4) < 30;
  } finally {
    fs.closeSync(fd);
  }
}

function filesUnder(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}

/** Sign the native files among the resources with the identity Tauri signs
 *  the app with, under the hardened runtime and with a secure timestamp. */
function signResources(triple) {
  const identity = process.env.APPLE_SIGNING_IDENTITY?.trim();
  if (!triple.includes("apple-darwin") || !identity || identity === "-") return;
  if (process.platform !== "darwin") throw new Error("signing for macOS needs a Mac");
  const natives = filesUnder(out).filter(machO);
  for (const file of natives) {
    execFileSync("codesign", ["--force", "--timestamp", "--options", "runtime", "--sign", identity, file], { stdio: "inherit" });
  }
  step(`${natives.length} native files signed`);
}

/* ------------------------------------------------------------------- main */

/** Tauri copies resources into the cargo target folder but never removes
 *  what a later build dropped: start that copy over too. */
function clearStaleCopies(triple) {
  const target = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(root, "src-tauri", "target");
  for (const profile of ["release", "debug"]) {
    for (const dir of [path.join(target, profile, "engine"), path.join(target, triple, profile, "engine")]) {
      if (fs.existsSync(path.join(dir, "dist", "main.js"))) fs.rmSync(dir, { recursive: true, force: true });
    }
    // The AppImage is assembled in folders kept from the last build as well.
    for (const base of [path.join(target, profile, "bundle"), path.join(target, triple, profile, "bundle")]) {
      fs.rmSync(path.join(base, "appimage_deb"), { recursive: true, force: true });
      const appimage = path.join(base, "appimage");
      if (fs.existsSync(appimage)) {
        for (const entry of fs.readdirSync(appimage)) {
          if (entry.endsWith(".AppDir")) fs.rmSync(path.join(appimage, entry), { recursive: true, force: true });
        }
      }
    }
  }
}

const triple = arg("--target") || process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple();
clearStaleCopies(triple);
await bundle();
copyPackages(nodeTarget(triple));
signResources(triple);
if (!process.argv.includes("--no-node")) await fetchNode(triple);
step("done");
