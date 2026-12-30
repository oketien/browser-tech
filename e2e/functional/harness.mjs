// Functional tests run the real app (Rust core, engine, camoucore) with real
// browsers. Each test file gets its own sandbox: an Xvfb display, a D-Bus
// session, HOME and XDG folders, a portable data folder and free ports, so
// nothing reaches the user's screen, keyring, browsers or data. Linux only.
//
// Browsers are not downloaded for every test: the folders in FUNC_SEED
// (browsers/, tools/, geoip/) are hard-linked into each sandbox. See
// docs/TESTING.md.

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Session, waitUntil } from "../app/webdriver.mjs";

export { waitUntil };

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const targetDir = process.env.CARGO_TARGET_DIR ?? path.join(root, "src-tauri", "target");
export const appBinary = process.env.APP_BINARY ?? path.join(targetDir, "debug", "camou-manager");
export const workRoot = process.env.FUNC_WORK_ROOT ?? path.join(os.homedir(), ".cache", "camou-func");
export const seedDir = process.env.FUNC_SEED ?? path.join(workRoot, "seed");
const appVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;

/** The engine's own Playwright: a client must match the server's version. */
export const playwright = createRequire(path.join(root, "engine", "package.json"))("playwright-core");

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** A display number nobody uses: 120 and up (never :99, kept for others). */
function freeDisplay(preferred) {
  if (preferred && !fs.existsSync(`/tmp/.X${preferred}-lock`) && !fs.existsSync(`/tmp/.X11-unix/X${preferred}`)) return preferred;
  const start = 120 + (process.pid % 60);
  for (let i = 0; i < 80; i++) {
    const n = 120 + ((start - 120 + i) % 80);
    if (!fs.existsSync(`/tmp/.X${n}-lock`) && !fs.existsSync(`/tmp/.X11-unix/X${n}`)) return n;
  }
  throw new Error("no free X display between :120 and :199");
}

/** Hard-link a folder tree (copy if the link fails, e.g. another file system). */
function linkTree(from, to) {
  try {
    execFileSync("cp", ["-al", from, to]);
  } catch {
    execFileSync("cp", ["-a", from, to]);
  }
}

/** Processes whose program or command line lies under `dir`. */
export function processesUnder(dir) {
  const found = [];
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    if (Number(pid) === process.pid) continue;
    try {
      const exe = fs.readlinkSync(`/proc/${pid}/exe`);
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (exe.startsWith(dir) || cmd.includes(dir)) found.push(Number(pid));
    } catch {
      /* gone, or not ours */
    }
  }
  return found;
}

function killAll(pids, signal) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/*
 * The engine copied off the source disk (an NTFS FUSE mount on this machine,
 * where Node.js took over 30 s to load camoucore while other tests ran) into
 * an AppImage-style resource tree: with APPDIR pointing at it, Tauri's
 * resource_dir() is $APPDIR/usr/lib/<product>, and the app takes
 * resource_dir/engine/dist/main.js before the source tree, as a packaged app
 * does. One copy per content of engine/dist and the lock file, so the code
 * under test is always the current build. FUNC_FAST_ENGINE=0 runs the
 * engine from the source tree.
 */
const PRODUCT = "Camou Manager";
let fastEngine;

function filesUnder(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(full, base) : [path.relative(base, full)];
  });
}

function fastEngineEnv() {
  if (process.env.FUNC_FAST_ENGINE === "0") return {};
  if (fastEngine === undefined) {
    const source = path.join(root, "engine");
    const hash = crypto.createHash("sha256");
    for (const f of filesUnder(path.join(source, "dist")).sort()) hash.update(f).update(fs.readFileSync(path.join(source, "dist", f)));
    hash.update(fs.readFileSync(path.join(source, "package-lock.json")));
    const dir = path.join(workRoot, `engine-${hash.digest("hex").slice(0, 12)}`);
    const engineIn = (base) => path.join(base, "usr", "lib", PRODUCT, "engine");
    try {
      if (!fs.existsSync(path.join(engineIn(dir), "dist", "main.js"))) {
        // Built beside it and renamed into place: parallel tests never see half a copy.
        fs.mkdirSync(workRoot, { recursive: true });
        const tmp = fs.mkdtempSync(path.join(workRoot, "engine-tmp-"));
        for (const name of ["package.json", "dist", "node_modules"]) {
          fs.cpSync(path.join(source, name), path.join(engineIn(tmp), name), { recursive: true, verbatimSymlinks: true });
        }
        fs.symlinkSync(PRODUCT, path.join(tmp, "usr", "lib", "camou-manager"));
        try {
          fs.renameSync(tmp, dir);
        } catch {
          fs.rmSync(tmp, { recursive: true, force: true }); // another test made it first
        }
      }
      fastEngine = { APPDIR: dir };
    } catch (e) {
      console.error(`harness: no engine copy (${e.message}); using engine/dist`);
      fastEngine = {};
    }
  }
  return fastEngine;
}

/* At most FUNC_SLOTS apps (default 5) run at once on this machine, across
 * every test process: each app holds a slot file while it runs. */
const slotDir = path.join(workRoot, "slots");
const maxSlots = Number(process.env.FUNC_SLOTS ?? 5);

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

async function acquireSlot(label) {
  fs.mkdirSync(slotDir, { recursive: true });
  for (;;) {
    for (let i = 0; i < maxSlots; i++) {
      const file = path.join(slotDir, `slot-${i}`);
      try {
        fs.writeFileSync(file, `${process.pid} ${label}\n`, { flag: "wx" });
        return file;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        const pid = Number(fs.readFileSync(file, "utf8").split(" ")[0]);
        if (pid && !pidAlive(pid)) fs.rmSync(file, { force: true });
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/* Apps of this process, stopped hard if the process is told to end. */
const live = new Set();
function stopAllNow() {
  for (const app of live) app.kill();
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(sig, () => {
    stopAllNow();
    process.exit(130);
  });
}
process.once("exit", stopAllNow);

/**
 * Start the app in a new sandbox. Options:
 * - name: a label for the folder
 * - seed: hard-link FUNC_SEED's browsers/tools/geoip into the data folder, and
 *   copy its camouwolf-addons (default true)
 * - settings: merged into settings.json before the first start
 * - env: more environment for the app
 */
export async function startApp(opts = {}) {
  const app = new App(opts);
  try {
    await app.init();
  } catch (e) {
    const logs = app.logs();
    await app.stop().catch(() => {});
    throw new Error(`starting the app: ${e.message}\n${logs}`);
  }
  return app;
}

export class App {
  constructor(opts) {
    this.opts = opts;
    this.name = opts.name ?? "app";
  }

  async init() {
    if (process.platform !== "linux") throw new Error("functional tests run on Linux only");
    this.slot = await acquireSlot(this.name);
    live.add(this);
    if (!fs.existsSync(appBinary)) throw new Error(`no app at ${appBinary}: build it first (npx tauri build --debug --no-bundle)`);
    fs.mkdirSync(workRoot, { recursive: true });
    this.work = fs.mkdtempSync(path.join(workRoot, `${this.name}-`));
    this.exe = path.join(this.work, "camou-manager");
    try {
      fs.linkSync(appBinary, this.exe);
    } catch {
      fs.copyFileSync(appBinary, this.exe);
      fs.chmodSync(this.exe, 0o755);
    }
    this.data = path.join(this.work, "data");
    this.home = path.join(this.work, "home");
    this.runtime = path.join(this.work, "run");
    for (const d of [this.data, this.home]) fs.mkdirSync(d, { recursive: true });
    fs.mkdirSync(this.runtime, { mode: 0o700 });
    if (this.opts.seed !== false) {
      for (const part of ["browsers", "tools", "geoip"]) {
        const from = path.join(seedDir, part);
        if (fs.existsSync(from)) linkTree(from, path.join(this.data, part));
      }
      // Camouwolf's default addons (uBlock Origin Lite), which camoucore
      // otherwise downloads at the first Camouwolf launch of every app: a
      // slow network made that launch outlast its 180 s. Copied, as camoucore
      // replaces the folder when the pin changes.
      const addons = path.join(seedDir, "camouwolf-addons");
      if (fs.existsSync(addons)) fs.cpSync(addons, path.join(this.data, "cache", "engine", "camouwolf", "addons"), { recursive: true });
    }
    this.apiPort = await freePort();
    this.apiToken = crypto.randomBytes(16).toString("hex");
    const settings = {
      onboardingDone: true,
      lastSeenVersion: appVersion,
      checkUpdatesOnStart: false,
      checkBrowserUpdates: false,
      autoUpdateGeoip: false,
      showTips: false,
      soundEnabled: false,
      apiEnabled: true,
      apiPort: this.apiPort,
      apiToken: this.apiToken,
      ...this.opts.settings,
    };
    fs.writeFileSync(path.join(this.data, "settings.json"), JSON.stringify(settings, null, 2));
    await this.startDriver();
    await this.open();
  }

  async startDriver() {
    // Each slot has its own display, so parallel tests do not race for one.
    this.display = this.opts.display ?? freeDisplay(141 + Number(path.basename(this.slot).split("-")[1]));
    this.driverPort = await freePort();
    this.nativePort = await freePort();
    this.logFile = path.join(this.work, "driver.log");
    const log = fs.openSync(this.logFile, "a");
    const tauriDriver = process.env.TAURI_DRIVER ?? "tauri-driver";
    const args = ["--port", String(this.driverPort), "--native-port", String(this.nativePort)];
    if (process.env.NATIVE_DRIVER) args.push("--native-driver", process.env.NATIVE_DRIVER);
    const env = {
      ...process.env,
      // X11 on the private display only: with WAYLAND_DISPLAY set, windows
      // would open on the user's own screen.
      GDK_BACKEND: "x11",
      HOME: this.home,
      XDG_RUNTIME_DIR: this.runtime,
      XDG_DATA_HOME: path.join(this.home, ".local", "share"),
      XDG_CONFIG_HOME: path.join(this.home, ".config"),
      XDG_CACHE_HOME: path.join(this.home, ".cache"),
      CAMOU_MANAGER_PORTABLE: "1",
      ...fastEngineEnv(),
      ...this.opts.env,
    };
    // Nor the user's session bus, keyring or agents.
    for (const k of ["WAYLAND_DISPLAY", "WAYLAND_SOCKET", "DBUS_SESSION_BUS_ADDRESS", "SESSION_MANAGER", "XAUTHORITY", "GNOME_KEYRING_CONTROL", "SSH_AUTH_SOCK", "GPG_AGENT_INFO"]) delete env[k];
    this.driver = spawn(
      "xvfb-run",
      ["-n", String(this.display), "-s", "-screen 0 1280x800x24 -nolisten tcp", "dbus-run-session", "--", tauriDriver, ...args],
      { env, stdio: ["ignore", log, log], detached: true },
    );
    this.driver.unref();
    this.driverBase = `http://127.0.0.1:${this.driverPort}`;
    await waitUntil(async () => (await fetch(`${this.driverBase}/status`)).ok, "tauri-driver", 30_000);
  }

  /** Open the app (a new WebDriver session) and wait for its window. */
  async open() {
    this.session = await Session.start(this.driverBase, { "tauri:options": { application: this.exe } }, 120_000);
    await this.session.waitFor("nav button", undefined, 60_000);
    // The engine starts on its first call. The app gives a call 30 s, and a
    // cold start (Node.js reading camoucore from a slow disk while other
    // tests run) can take longer: ask again until it answers.
    this.engineInfo = await waitUntil(
      async () => {
        try {
          return await this.engine("engine.info");
        } catch (e) {
          if (/did not answer|engine_stopped|not running|starting/i.test(e.message)) return null;
          throw e;
        }
      },
      "the engine",
      300_000,
      1000,
    );
  }

  invoke(command, args = {}) {
    return this.session.invoke(command, args);
  }

  /** A call to the engine, through the app. */
  engine(method, params = {}) {
    return this.invoke("engine_call", { method, params });
  }

  /** A request to the app's local API; throws with the body on errors. */
  async api(method, route, body) {
    const res = await fetch(`http://127.0.0.1:${this.apiPort}${route}`, {
      method,
      headers: { Authorization: `Bearer ${this.apiToken}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(240_000),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${text}`);
    return json;
  }

  /** Create one profile (settings as the form sends them) and return it. */
  async createProfile(settings = {}, extra = {}) {
    const res = await this.invoke("profiles_create", { input: { settings: { engine: "camoucat", ...settings }, count: 1, ...extra } });
    if (res.error || res.ids.length !== 1) throw new Error(`profiles_create: ${JSON.stringify(res)}`);
    return this.profile(res.ids[0]);
  }

  async profile(id) {
    const p = (await this.invoke("profiles_list")).find((x) => x.id === id);
    if (!p) throw new Error(`no profile ${id}`);
    return p;
  }

  /**
   * Open a profile through the API and connect Playwright to it. Returns
   * { browser, context, page, automation }; call app.stopProfile(id) after.
   */
  async launch(id, body = {}) {
    const res = await this.api("POST", `/api/v1/profiles/${id}/start`, body);
    const pw = res.automation.playwright;
    const browser = await playwright[pw.browserType].connect(pw.wsEndpoint, { timeout: 60_000 });
    const context = browser.contexts()[0];
    const page = context.pages()[0] ?? (await context.newPage());
    return { browser, context, page, automation: res.automation, started: res.started };
  }

  async stopProfile(id) {
    await this.api("POST", `/api/v1/profiles/${id}/stop`, {});
    await waitUntil(async () => !(await this.profile(id)).running, `profile ${id} to close`, 60_000);
  }

  /** Quit the app and open it again on the same data. */
  async restart() {
    await this.quit();
    await this.open();
  }

  /** Quit as the tray's Quit does and wait for the process to end. */
  async quit() {
    if (!this.session) return;
    await this.session.run("window.__TAURI_INTERNALS__.invoke('quit_app'); return true;").catch(() => {});
    // Let the app close its browsers and exit by itself: ending the session
    // first would kill it on the spot.
    await waitUntil(() => !this.appPids().length, "the app to exit", 60_000).catch(() => {});
    await this.session.end();
    this.session = null;
    await waitUntil(() => !this.appPids().length, "the app to exit", 15_000).catch(() => killAll(this.appPids(), "SIGKILL"));
  }

  appPids() {
    return processesUnder(this.work).filter((pid) => {
      try {
        return fs.readlinkSync(`/proc/${pid}/exe`) === this.exe;
      } catch {
        return false;
      }
    });
  }

  /** The end of the driver log and of the app's newest log file. */
  logs(chars = 6000) {
    let out = "";
    if (!this.work) return out;
    try {
      out += `--- driver ---\n${fs.readFileSync(this.logFile, "utf8").slice(-chars)}\n`;
    } catch {
      /* none */
    }
    try {
      const dir = path.join(this.data, "logs");
      const newest = fs
        .readdirSync(dir)
        .map((f) => path.join(dir, f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
      if (newest) out += `--- app (${path.basename(newest)}) ---\n${fs.readFileSync(newest, "utf8").slice(-chars)}\n`;
    } catch {
      /* none */
    }
    return out;
  }

  async screenshot(name) {
    const dir = path.join(root, "test-results", "functional");
    fs.mkdirSync(dir, { recursive: true });
    const png = await this.session?.screenshot().catch(() => null);
    if (png) fs.writeFileSync(path.join(dir, `${this.name}-${name}.png`), Buffer.from(png, "base64"));
  }

  /** Quit, stop the display and D-Bus, kill what is left, remove the folder. */
  async stop() {
    if (!this.work || this.stopped) return;
    await this.quit().catch(() => {});
    if (this.driver) {
      try {
        process.kill(-this.driver.pid, "SIGTERM");
      } catch {
        /* gone */
      }
    }
    await waitUntil(() => !processesUnder(this.work).length, "the sandbox's processes to end", 15_000).catch(() => {});
    this.kill();
  }

  /** Stop everything at once, without asking the app (also on signals). */
  kill() {
    if (this.stopped) return;
    this.stopped = true;
    live.delete(this);
    if (this.work) {
      killAll(processesUnder(this.work), "SIGKILL");
      if (this.driver) {
        try {
          process.kill(-this.driver.pid, "SIGKILL");
        } catch {
          /* gone */
        }
      }
      // The desktop portal and gvfs mount FUSE folders in the runtime folder.
      for (const m of ["doc", "gvfs"]) {
        try {
          execFileSync("fusermount3", ["-uz", path.join(this.runtime, m)], { stdio: "ignore" });
        } catch {
          /* not mounted */
        }
      }
      if (process.env.KEEP_APP_DATA !== "1") {
        try {
          fs.rmSync(this.work, { recursive: true, force: true });
        } catch {
          /* a mount still busy: left for the next run's cleanup */
        }
      }
    }
    if (this.slot) fs.rmSync(this.slot, { force: true });
  }
}

/**
 * A local web server for the browsers to load: 127.0.0.1 on a free port.
 * `routes` maps a path to (req, res, body) => void; every request is kept
 * in `requests`. Default pages: / (a titled page), /echo (the request as
 * JSON).
 */
export async function webServer(routes = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, remote: req.socket.remoteAddress });
      const route = routes[new URL(req.url, "http://x").pathname];
      if (route) return route(req, res, body);
      if (req.url.startsWith("/echo")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }));
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Test page</title></head><body><h1>Test page</h1><p id="path">${req.url}</p></body></html>`);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
