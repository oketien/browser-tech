#!/usr/bin/env node
// Release files, for .github/workflows/release.yml (and by hand):
//
//   collect --target <triple> --out <dir>
//     Copies what `npm run release` made (installers, and the update bundles
//     with their .sig files when updater signing is on) into <dir>, under
//     names without spaces (GitHub would rename them on upload, and the
//     update feed must name them exactly).
//
//   manifest --dir <dir> --url-base <url> [--notes-file <file>]
//     Writes <dir>/latest.json (the Tauri updater feed: one entry per signed
//     update bundle) and <dir>/SHA256SUMS.txt.
//
//   signing-config --out <file>
//     Writes a Tauri config to merge into the release build (--config) that
//     turns on what the environment has keys for: updater signatures
//     (UPDATER_PUBKEY with TAURI_SIGNING_PRIVATE_KEY) and Windows code
//     signing (WINDOWS_SIGN_COMMAND, or WINDOWS_CERTIFICATE_THUMBPRINT with
//     WINDOWS_TIMESTAMP_URL). macOS signing needs none: Tauri reads
//     APPLE_SIGNING_IDENTITY itself.
//
//   notes
//     Prints the CHANGELOG.md section of the app version (release notes).
//
//   version [--tag <tag>]
//     Prints the app version; with --tag, fails unless the tag is v<version>
//     and package.json, Cargo.toml and tauri.conf.json agree on it.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function need(name) {
  const value = arg(name);
  if (!value) throw new Error(`${name} is missing`);
  return value;
}

function appConfig() {
  return JSON.parse(fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
}

/* ---------------------------------------------------------------- version */

export function versions() {
  const tauri = appConfig().version;
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  const cargo = /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/ms.exec(fs.readFileSync(path.join(root, "src-tauri", "Cargo.toml"), "utf8"))?.[1];
  return { "tauri.conf.json": tauri, "package.json": pkg, "Cargo.toml": cargo };
}

function version() {
  const found = versions();
  const tag = arg("--tag");
  if (tag) {
    const differ = Object.entries(found).filter(([, v]) => `v${v}` !== tag);
    if (differ.length) throw new Error(`tag ${tag} does not match ${differ.map(([f, v]) => `${f} (${v})`).join(", ")}`);
  }
  console.log(found["tauri.conf.json"]);
}

/* -------------------------------------------------------------- signing */

export function signingConfig(env) {
  const config = {};
  const on = [];
  const pubkey = env.UPDATER_PUBKEY?.trim();
  if (pubkey && env.TAURI_SIGNING_PRIVATE_KEY?.trim()) {
    config.bundle = { createUpdaterArtifacts: true };
    config.plugins = { updater: { pubkey } };
    on.push("update bundles");
  } else if (pubkey || env.TAURI_SIGNING_PRIVATE_KEY?.trim()) {
    throw new Error("updater signing needs both UPDATER_PUBKEY and TAURI_SIGNING_PRIVATE_KEY");
  }
  const thumbprint = env.WINDOWS_CERTIFICATE_THUMBPRINT?.trim();
  const command = env.WINDOWS_SIGN_COMMAND?.trim();
  if (command && thumbprint) throw new Error("Windows signing: WINDOWS_SIGN_COMMAND or a certificate, not both");
  if (command) {
    // A signing service (Azure Artifact Signing, a cloud HSM…): Tauri runs
    // the command for each file, %1 standing for the file.
    if (!command.includes("%1")) throw new Error("WINDOWS_SIGN_COMMAND must name the file as %1");
    config.bundle ??= {};
    config.bundle.windows = { signCommand: command };
    on.push("Windows code (command)");
  } else if (thumbprint) {
    config.bundle ??= {};
    config.bundle.windows = {
      certificateThumbprint: thumbprint,
      digestAlgorithm: "sha256",
      timestampUrl: env.WINDOWS_TIMESTAMP_URL?.trim() || "http://timestamp.digicert.com",
    };
    on.push("Windows code");
  }
  return { config, on };
}

function signing() {
  const { config, on } = signingConfig(process.env);
  fs.writeFileSync(path.resolve(need("--out")), JSON.stringify(config, null, 2) + "\n");
  console.log(`[release-files] signing: ${on.length ? on.join(", ") : "nothing (no keys)"}`);
}

/* ------------------------------------------------------------------ notes */

/** The body of the `## <version>` section of a changelog. */
export function changelogSection(text, version) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `## ${version}` || l.trim().startsWith(`## ${version} `));
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

function notes() {
  const text = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  const body = changelogSection(text, appConfig().version);
  if (!body) throw new Error(`CHANGELOG.md has no section for ${appConfig().version}`);
  console.log(body);
}

/* ---------------------------------------------------------------- collect */

/** What a bundle file is: the system and kind of package, by Tauri's names. */
export function kindOf(name) {
  if (name.endsWith(".AppImage")) return { os: "linux", kind: "appimage" };
  if (name.endsWith(".deb")) return { os: "linux", kind: "deb" };
  if (name.endsWith(".rpm")) return { os: "linux", kind: "rpm" };
  if (name.endsWith("-setup.exe")) return { os: "windows", kind: "nsis" };
  if (name.endsWith(".msi")) return { os: "windows", kind: "msi" };
  if (name.endsWith(".app.tar.gz")) return { os: "darwin", kind: "app" };
  if (name.endsWith(".dmg")) return { os: "darwin", kind: "dmg" };
  return null;
}

/** The CPU a file is for, from the arch word Tauri puts in its name. */
export function archOf(name) {
  if (/(^|[_.-])(amd64|x86_64|x64)([_.-]|$)/.test(name)) return "x86_64";
  if (/(^|[_.-])(aarch64|arm64)([_.-]|$)/.test(name)) return "aarch64";
  return null;
}

function bundleDir(triple) {
  const target = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(root, "src-tauri", "target");
  for (const dir of [path.join(target, triple, "release", "bundle"), path.join(target, "release", "bundle")]) {
    if (fs.existsSync(dir)) return dir;
  }
  throw new Error(`no bundle folder for ${triple} under ${target}`);
}

function collect() {
  const triple = need("--target");
  const out = path.resolve(need("--out"));
  const { productName, version } = appConfig();
  const arch = triple.startsWith("x86_64") ? "x64" : triple.startsWith("aarch64") ? "aarch64" : triple.split("-")[0];
  const dir = bundleDir(triple);
  fs.mkdirSync(out, { recursive: true });
  let count = 0;
  for (const sub of fs.readdirSync(dir)) {
    if (!fs.statSync(path.join(dir, sub)).isDirectory()) continue;
    for (const name of fs.readdirSync(path.join(dir, sub))) {
      const base = name.endsWith(".sig") ? name.slice(0, -4) : name;
      const kind = kindOf(base);
      if (!kind) continue;
      // The macOS update bundle is named after the app alone; every other
      // file carries the version, and older ones may lie next to it.
      let renamed;
      if (kind.kind === "app") renamed = `${productName}_${version}_${arch}.app.tar.gz`;
      else if (base.includes(version)) renamed = base;
      else continue;
      renamed = renamed.replaceAll(" ", "-") + (name.endsWith(".sig") ? ".sig" : "");
      fs.copyFileSync(path.join(dir, sub, name), path.join(out, renamed));
      console.log(`[release-files] ${sub}/${name} → ${renamed}`);
      count++;
    }
  }
  if (!count) throw new Error(`nothing to collect in ${dir}`);
}

/* --------------------------------------------------------------- manifest */

/** Which package a plain `<os>-<arch>` entry points at: the one that can
 *  replace itself without asking for a password. */
const DEFAULT_KIND = { linux: "appimage", windows: "nsis", darwin: "app" };

export function buildManifest(files, { version, urlBase, notes, date }) {
  const platforms = {};
  for (const sig of files.filter((f) => f.name.endsWith(".sig")).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = sig.name.slice(0, -4);
    const kind = kindOf(name);
    const arch = archOf(name);
    if (!kind || !arch || kind.kind === "dmg") continue;
    const entry = { signature: sig.text.trim(), url: `${urlBase.replace(/\/+$/, "")}/${encodeURIComponent(name)}` };
    platforms[`${kind.os}-${arch}-${kind.kind}`] = entry;
    if (kind.kind === DEFAULT_KIND[kind.os]) platforms[`${kind.os}-${arch}`] = entry;
  }
  return { version, notes, pub_date: date, platforms };
}

function manifest() {
  const dir = path.resolve(need("--dir"));
  const urlBase = need("--url-base");
  const notesFile = arg("--notes-file");
  const notes = notesFile ? fs.readFileSync(notesFile, "utf8").trim() : "";
  const names = fs.readdirSync(dir).filter((n) => n !== "latest.json" && n !== "SHA256SUMS.txt" && fs.statSync(path.join(dir, n)).isFile());
  const files = names.map((name) => ({ name, text: name.endsWith(".sig") ? fs.readFileSync(path.join(dir, name), "utf8") : "" }));
  const feed = buildManifest(files, { version: appConfig().version, urlBase, notes, date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") });
  const entries = Object.keys(feed.platforms).length;
  if (entries) {
    fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify(feed, null, 2) + "\n");
    console.log(`[release-files] latest.json: ${Object.keys(feed.platforms).join(", ")}`);
  } else {
    console.log("[release-files] no signed update bundles: no latest.json");
  }
  const sums = names
    .filter((n) => !n.endsWith(".sig"))
    .sort()
    .map((n) => `${createHash("sha256").update(fs.readFileSync(path.join(dir, n))).digest("hex")}  ${n}`);
  fs.writeFileSync(path.join(dir, "SHA256SUMS.txt"), sums.join("\n") + "\n");
  console.log(`[release-files] SHA256SUMS.txt: ${sums.length} files`);
}

/* ------------------------------------------------------------------- main */

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  const run = { collect, manifest, notes, "signing-config": signing, version }[command];
  if (!run) {
    console.error("usage: release-files.mjs collect|manifest|signing-config|notes|version …");
    process.exit(2);
  }
  try {
    run();
  } catch (e) {
    console.error(`[release-files] ${e.message}`);
    process.exit(1);
  }
}
