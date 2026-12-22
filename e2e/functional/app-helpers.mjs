// Helpers for the "app" area tests (PLAN group A and K): processes of a
// sandbox, a second start of the app, the window, zip files, minisign
// signatures for the updater, and scans of folders for files and secrets.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { Session } from "../app/webdriver.mjs";
import { App, root, waitUntil } from "./harness.mjs";

export const vi = JSON.parse(fs.readFileSync(path.join(root, "src", "locales", "vi.json"), "utf8"));

/* ------------------------------------------------------------ slow starts */

// On a busy machine with a slow disk the engine can take 30-90 s to load its
// modules (PLAN K, last note), longer than the 30 s the app gives
// engine.info, which the harness waits for. These retry rather than fail.
const slowEngine = (e) => /did not answer engine\.info|engine_stopped|the engine stopped/.test(String(e?.message ?? e));

/**
 * startApp, but the first open waits up to 5 minutes for a slow engine (in
 * the same sandbox) instead of failing after the app's 30 s; and a start
 * that still fails that way is tried again in a new sandbox.
 */
export async function startAppPatient(opts, tries = 2) {
  for (let i = 1; ; i++) {
    const app = new App(opts);
    app.open = () => openPatient(app, App.prototype.open.bind(app));
    try {
      await app.init();
      return app;
    } catch (e) {
      const logs = app.logs();
      await app.stop().catch(() => {});
      if (i >= tries || !slowEngine(e)) throw new Error(`starting the app: ${e.message}\n${logs}`);
      console.error(`[${opts.name}] the engine was slow to start (try ${i}); starting again`);
    }
  }
}

/** app.open(), waiting longer for a slow engine. */
export async function openPatient(app, open = () => app.open()) {
  try {
    await open();
  } catch (e) {
    if (!slowEngine(e) || !app.session) throw e;
    await waitUntil(async () => !!(await app.engine("engine.info")), "the engine to answer", 300_000, 1000);
    app.engineInfo = await app.engine("engine.info");
  }
}

export async function restartPatient(app) {
  await app.quit();
  await openPatient(app);
}

/**
 * Let the engine finish starting before the next step changes something
 * that restarts it: it answers a call, and its status says it runs. (Two
 * restarts in a row leave a wrong status; app-engine.test.mjs shows that
 * on its own. Other tests must not trip over it.)
 */
export async function settleEngine(app) {
  await enginePatient(app, "engine.ping");
  if ((await app.invoke("engine_status")).running) return;
  await sleep(3500); // the old engine's kill timer
  await app.invoke("engine_restart");
  await enginePatient(app, "engine.ping");
  await sleep(3500);
  if (!(await app.invoke("engine_status")).running) throw new Error(`the engine status stays wrong: ${JSON.stringify(await app.invoke("engine_status"))}`);
}

/** An engine call that waits out a slow (re)start of the engine. */
export async function enginePatient(app, method, params = {}, timeoutMs = 240_000) {
  let result;
  await waitUntil(async () => {
    result = await app.engine(method, params);
    return true;
  }, `the engine to answer ${method}`, timeoutMs, 1000);
  return result;
}

/* ------------------------------------------------------------ processes */

function procStat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = s.slice(s.lastIndexOf(")") + 2).split(" ");
    return { state: rest[0], ppid: Number(rest[1]), start: rest[19] };
  } catch {
    return null;
  }
}

function readCmd(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
  } catch {
    return "";
  }
}

function readExe(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return "";
  }
}

function readEnv(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  } catch {
    return [];
  }
}

const allPids = () =>
  fs
    .readdirSync("/proc")
    .filter((d) => /^\d+$/.test(d))
    .map(Number);

/**
 * The processes of a sandbox: the app, its engine (Node), the browsers and
 * tools it started. kind: app | engine | browser | tool | other.
 */
export function sandboxProcs(app) {
  const out = [];
  const browsers = path.join(app.data, "browsers") + path.sep;
  const tools = path.join(app.data, "tools") + path.sep;
  for (const pid of allPids()) {
    if (pid === process.pid) continue;
    const st = procStat(pid);
    if (!st || st.state === "Z") continue;
    const exe = readExe(pid);
    if (!exe) continue;
    const cmd = readCmd(pid);
    const env = readEnv(pid);
    const ours = exe.startsWith(app.work) || cmd.includes(app.work) || env.includes(`CAMOU_DATA_DIR=${app.data}`);
    if (!ours) continue;
    let kind = "other";
    if (exe === app.exe) kind = "app";
    else if (cmd.includes(path.join("engine", "dist", "main.js"))) kind = "engine";
    else if (exe.startsWith(browsers)) kind = "browser";
    else if (exe.startsWith(tools)) kind = "tool";
    out.push({ pid, kind, ppid: st.ppid, start: st.start, exe, cmd: cmd.slice(0, 8000) });
  }
  return out;
}

export const procsOfKind = (app, kind) => sandboxProcs(app).filter((p) => p.kind === kind);

/** A process and every process under it (by parent pid), now. */
export function processTree(rootPid) {
  const info = new Map();
  for (const pid of allPids()) {
    const st = procStat(pid);
    if (st) info.set(pid, st);
  }
  const out = [];
  const queue = [rootPid];
  const seen = new Set();
  while (queue.length) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const st = info.get(pid);
    if (!st) continue;
    out.push({ pid, start: st.start, exe: readExe(pid), cmd: readCmd(pid).slice(0, 300) });
    for (const [child, s] of info) if (s.ppid === pid) queue.push(child);
  }
  return out;
}

/** Those of `list` (from processTree) that still run (same pid, same start). */
export function stillAlive(list) {
  return list.filter((p) => {
    const st = procStat(p.pid);
    return st && st.start === p.start && st.state !== "Z";
  });
}

export function kill(pids, signal = "SIGKILL") {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      /* gone */
    }
  }
}

/** The environment the running app has (DISPLAY, D-Bus, HOME, XDG...). */
export function appEnv(app) {
  const pid = app.appPids()[0];
  if (!pid) throw new Error("the app is not running");
  const env = {};
  for (const kv of readEnv(pid)) {
    const i = kv.indexOf("=");
    if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return env;
}

/**
 * Start the app's executable a second time, as the desktop would to hand it
 * a link: same display, D-Bus session, HOME and XDG folders as the running
 * one; WebDriver's own variables are left out. Resolves with the exit.
 */
export function secondStart(app, args, timeoutMs = 60_000) {
  const env = appEnv(app);
  for (const k of Object.keys(env)) if (/^(WEBKIT_|TAURI_WEBVIEW_AUTOMATION|TAURI_AUTOMATION)/.test(k)) delete env[k];
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(app.exe, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, ms: Date.now() - started, pid: child.pid });
    });
  });
}

/* ------------------------------------------------------------ the window */

/** Open the app with extra command-line arguments (a new WebDriver session). */
export async function openWithArgs(app, args) {
  app.session = await Session.start(app.driverBase, { "tauri:options": { application: app.exe, args } }, 120_000);
  await waitUntil(async () => !!(await app.invoke("app_info")), "the app to answer", 60_000);
}

/** Forget a WebDriver session whose app is gone (it quit by itself or was killed). */
export async function dropSession(app) {
  if (!app.session) return;
  await app.session.end().catch(() => {});
  app.session = null;
}

export async function windowVisible(app) {
  return app.invoke("plugin:window|is_visible", { label: "main" });
}

/** Click the close button of the app's own title bar, as a user does. */
export async function clickTitlebarClose(app) {
  const label = vi.titlebar.close;
  const found = await app.session.run(
    `const b = [...document.querySelectorAll("button")].find((x) => x.getAttribute("aria-label") === arguments[0] && x.getAttribute("title") === arguments[0]);
     if (!b) return false; b.click(); return true;`,
    label,
  );
  if (!found) throw new Error(`no title bar button "${label}"`);
}

/** Wait for the app's processes to be gone; true if it exited by itself in time. */
export async function waitAppExit(app, timeoutMs) {
  try {
    await waitUntil(() => app.appPids().length === 0, "the app to exit", timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ files */

/** Every file and folder under `dir` (lstat; links not followed), relative paths. */
export function walk(dir, skip = () => false) {
  const out = [];
  const visit = (d) => {
    let names;
    try {
      names = fs.readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = path.join(d, name);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        continue;
      }
      const rel = path.relative(dir, p);
      if (skip(rel, st)) continue;
      out.push({ path: p, rel, mode: st.mode & 0o7777, dir: st.isDirectory(), link: st.isSymbolicLink(), size: st.size, uid: st.uid });
      if (st.isDirectory()) visit(p);
    }
  };
  visit(dir);
  return out;
}

/** Files under `dir` holding any of `needles` (plain text search of the bytes). */
export function grepTree(dir, needles, skip = () => false) {
  const hits = [];
  for (const f of walk(dir, skip)) {
    if (f.dir || f.link || f.size > 64 * 1024 * 1024) continue;
    let buf;
    try {
      buf = fs.readFileSync(f.path);
    } catch {
      continue;
    }
    for (const [name, value] of Object.entries(needles)) {
      if (buf.includes(Buffer.from(value))) hits.push({ file: f.rel, secret: name });
    }
  }
  return hits;
}

/** A zip file's entries: name -> Buffer (stored or deflated entries). */
export function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error(`${file} is not a zip file`);
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("bad zip central directory");
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    entries.set(name, method === 0 ? Buffer.from(data) : zlib.inflateRawSync(data));
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** The app's log files' text, joined. */
export function logText(app) {
  const dir = path.join(app.data, "logs");
  return fs
    .readdirSync(dir)
    .filter((n) => n.startsWith("camou-manager.log"))
    .sort()
    .map((n) => fs.readFileSync(path.join(dir, n), "utf8"))
    .join("");
}

/* ------------------------------------------------------------ minisign */

/**
 * A minisign key pair, as the Tauri updater reads keys and signatures: the
 * public key is base64 of the whole .pub file, a signature base64 of the
 * whole .sig file (prehashed Ed25519, BLAKE2b-512).
 */
export function minisignKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pk = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const keyId = crypto.randomBytes(8);
  const idHex = Buffer.from(keyId).reverse().toString("hex").toUpperCase();
  const pubFile = `untrusted comment: minisign public key ${idHex}\n${Buffer.concat([Buffer.from("Ed"), keyId, pk]).toString("base64")}\n`;
  return {
    keyId,
    privateKey,
    pubkey: Buffer.from(pubFile).toString("base64"),
    /** The updater's signature string for `data`. */
    sign(data) {
      const hash = crypto.createHash("blake2b512").update(data).digest();
      const sig = crypto.sign(null, hash, privateKey);
      const trusted = `timestamp:${Math.floor(Date.now() / 1000)}\tfile:update.tar.gz`;
      const global = crypto.sign(null, Buffer.concat([sig, Buffer.from(trusted)]), privateKey);
      const sigFile =
        `untrusted comment: signature from minisign secret key\n` +
        `${Buffer.concat([Buffer.from("ED"), keyId, sig]).toString("base64")}\n` +
        `trusted comment: ${trusted}\n${global.toString("base64")}\n`;
      return Buffer.from(sigFile).toString("base64");
    },
  };
}

/* ------------------------------------------------------------ misc */

/** A time zone whose date differs from the UTC date right now (for at least an hour). */
export function zoneWithOtherDate() {
  const h = new Date().getUTCHours();
  // Etc/GMT+12 is UTC-12 (POSIX signs are reversed), Etc/GMT-14 is UTC+14.
  return h < 11 ? "Etc/GMT+12" : "Etc/GMT-14";
}

export function dateIn(tz, d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Files outside `app.work` that the sandbox's app, engine and browsers hold
 * open (not system libraries, devices, sockets or pipes): where a portable
 * session writes outside its folder at run time.
 */
export function openFilesOutside(app) {
  const system = /^(\/usr|\/lib|\/lib64|\/etc|\/proc|\/sys|\/dev\/(null|zero|u?random|tty|pts|dri|nvidia|snd|input|fuse)|\/run\/user\/\d+\/(at-spi|dconf)|\/var\/cache\/fontconfig|\/opt)/;
  const out = new Map();
  for (const p of sandboxProcs(app).filter((x) => x.kind !== "other")) {
    let fds = [];
    try {
      fds = fs.readdirSync(`/proc/${p.pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let target;
      try {
        target = fs.readlinkSync(`/proc/${p.pid}/fd/${fd}`);
      } catch {
        continue;
      }
      if (!target.startsWith("/") || target.startsWith(app.work) || system.test(target)) continue;
      const key = target.replace(/ \(deleted\)$/, "");
      if (!out.has(key)) out.set(key, new Set());
      out.get(key).add(p.kind);
    }
  }
  return [...out].map(([file, kinds]) => `${file} (${[...kinds].join(", ")})`).sort();
}
