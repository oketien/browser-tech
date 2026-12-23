// A smoke test of the real app: Rust, the engine (Node.js + camoucore) and
// the window, driven through tauri-driver. Linux and Windows (tauri-driver
// has no macOS support). No browser is downloaded and nothing touches the
// user's own data: the app runs portable from a copy in a temporary folder,
// so its data and vault key stay in that folder.
//
//   npm run test:app            (builds the app first; see docs/TESTING.md)
//
// Environment: APP_BINARY (default: the debug build), TAURI_DRIVER,
// NATIVE_DRIVER (WebKitWebDriver or msedgedriver), DRIVER_PORT (4444).

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Session, waitUntil } from "./webdriver.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const exe = process.platform === "win32" ? "camou-manager.exe" : "camou-manager";
const targetDir = process.env.CARGO_TARGET_DIR ?? path.join(root, "src-tauri", "target");
const built = process.env.APP_BINARY ?? path.join(targetDir, "debug", exe);
const port = Number(process.env.DRIVER_PORT ?? 4444);
const base = `http://127.0.0.1:${port}`;

let work;
let app;
let driver;
let logFile;

// Windows: msedgedriver runs straight from here (what tauri-driver would
// start), with its verbose log, so a session that does not start says why.
const directEdge = process.platform === "win32" && !!process.env.NATIVE_DRIVER;
let edgeLog;

function tail(file, n) {
  try {
    return fs.readFileSync(file, "utf8").slice(-n);
  } catch {
    return "";
  }
}

/** Every DevToolsActivePort file under a few folders (where WebView2 wrote its port). */
function portFiles() {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.name === "DevToolsActivePort") out.push(p);
      else if (e.isDirectory() && depth > 0) walk(p, depth - 1);
    }
  };
  for (const d of [work, os.tmpdir(), process.env.LOCALAPPDATA].filter(Boolean)) walk(d, 4);
  return out.join("\n") || "(none)";
}

function driverLog() {
  if (!directEdge) return tail(logFile, 4000);
  return `${tail(logFile, 3000)}\n--- msedgedriver ---\n${tail(edgeLog, 6000)}\n--- DevToolsActivePort files ---\n${portFiles()}`;
}

/** What the driver needs to start the copy under test. */
function capabilities() {
  if (!directEdge) return { "tauri:options": { application: app } };
  return { browserName: "webview2", "ms:edgeChromium": true, "ms:edgeOptions": { binary: app, args: [] } };
}

/** Start the app (a new session) and wait for its first page. */
async function openApp() {
  const s = await Session.start(base, capabilities(), 120_000).catch((e) => {
    throw new Error(`${e.message}\n--- tauri-driver ---\n${driverLog()}`);
  });
  await s.waitFor("nav button", undefined, 60_000);
  return s;
}

/** Whether the copy under test still runs (closing the window only hides it). */
function appRunning() {
  if (process.platform === "win32") {
    const out = execFileSync("tasklist", ["/FI", `IMAGENAME eq ${exe}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
    return out.includes(exe);
  }
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      if (fs.readlinkSync(`/proc/${pid}/exe`) === app) return true;
    } catch {
      /* gone, or not ours */
    }
  }
  return false;
}

/** Quit as the tray's Quit does, end the session, and wait for the exit. */
async function closeApp(s) {
  await s.run("window.__TAURI_INTERNALS__.invoke('quit_app'); return true;").catch(() => {});
  await s.end();
  await waitUntil(() => !appRunning(), "the app to exit", 30_000);
}

async function saveScreenshot(s, name) {
  const dir = path.join(root, "test-results", "app");
  fs.mkdirSync(dir, { recursive: true });
  const png = await s.screenshot().catch(() => null);
  if (png) fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from(png, "base64"));
}

before(async () => {
  assert.ok(fs.existsSync(built), `no app at ${built}: build it first (npm run test:app)`);
  work = fs.mkdtempSync(path.join(os.tmpdir(), "camou-app-test-"));
  app = path.join(work, exe);
  fs.copyFileSync(built, app);
  fs.chmodSync(app, 0o755);
  // A first start speaks the system's language (an English Windows runner
  // would get English); these steps click Vietnamese labels, so the data
  // folder starts with only that choice made.
  fs.mkdirSync(path.join(work, "data"), { recursive: true });
  fs.writeFileSync(path.join(work, "data", "settings.json"), JSON.stringify({ language: "vi" }));
  logFile = path.join(work, "driver.log");
  const log = fs.openSync(logFile, "w");
  edgeLog = path.join(work, "msedgedriver.log");
  const args = directEdge ? [`--port=${port}`, "--verbose", `--log-path=${edgeLog}`] : ["--port", String(port)];
  if (process.env.NATIVE_DRIVER && !directEdge) args.push("--native-driver", process.env.NATIVE_DRIVER);
  // Portable: data next to the copy (work/data), vault key in a file. The
  // XDG folders keep the web view's own cache out of the user's too.
  const env = {
    ...process.env,
    CAMOU_MANAGER_PORTABLE: "1",
    XDG_DATA_HOME: path.join(work, "xdg", "data"),
    XDG_CONFIG_HOME: path.join(work, "xdg", "config"),
    XDG_CACHE_HOME: path.join(work, "xdg", "cache"),
  };
  if (process.platform === "linux") {
    // On the display we were given (Xvfb under xvfb-run): with WAYLAND_DISPLAY
    // set, GTK would open the window on the desktop's own screen instead.
    delete env.WAYLAND_DISPLAY;
    env.GDK_BACKEND = "x11";
  }
  driver = spawn(directEdge ? process.env.NATIVE_DRIVER : (process.env.TAURI_DRIVER ?? "tauri-driver"), args, {
    env,
    // A file, not a pipe: the app inherits it, and a pipe it keeps open
    // would hold this process up after the tests.
    stdio: ["ignore", log, log],
  });
  await waitUntil(async () => (await fetch(`${base}/status`)).ok, "tauri-driver", 30_000);
});

after(async () => {
  driver?.kill();
  if (process.env.KEEP_APP_DATA !== "1" && work) {
    // The app may still be letting go of its files for a moment (Windows).
    await waitUntil(
      () => {
        fs.rmSync(work, { recursive: true, force: true });
        return true;
      },
      "removing the test folder",
      10_000,
    ).catch(() => {});
  }
});

describe("the real app", { timeout: 300_000 }, () => {
  let profileId;

  it("starts, with the engine running", async () => {
    const s = await openApp();
    try {
      // First start: the welcome dialog.
      await (await s.button("Bỏ qua")).click();
      const status = await s.invoke("engine_status");
      await waitUntil(async () => (await s.invoke("engine_status")).running, "the engine", 60_000);
      const info = await s.invoke("engine_call", { method: "engine.info", params: {} });
      assert.match(info.camoucoreVersion, /^\d+\.\d+/);
      assert.ok(info.engines.some((e) => e.id === "camoucat" && e.supported));
      assert.equal((await s.invoke("app_info")).portable, true);
      void status;
    } catch (e) {
      await saveScreenshot(s, "start");
      throw new Error(`${e.message}\n--- tauri-driver ---\n${driverLog()}`);
    } finally {
      await closeApp(s);
    }
  });

  it("creates a profile with a fingerprint from the engine", async () => {
    const s = await openApp();
    try {
      await (await s.button("Tạo profile")).click();
      const name = await s.waitFor('[role="dialog"] input[placeholder="Để trống: tự đặt tên"]');
      await name.type("Smoke 1");
      await (await s.button("Camoucat · Firefox")).click();
      await (await s.button("Tạo")).click();
      await s.waitFor("[data-profile]", "Smoke 1", 120_000);
      const [p] = await s.invoke("profiles_list");
      assert.equal(p.name, "Smoke 1");
      assert.equal(p.engine, "camoucat");
      assert.ok(p.fingerprint?.userAgent.includes("Firefox"), "a Firefox user agent");
      profileId = p.id;
      const record = path.join(work, "data", "profiles", p.id, "fingerprint.json");
      assert.ok(fs.statSync(record).size > 1000, "fingerprint.json written");
    } catch (e) {
      await saveScreenshot(s, "create");
      throw new Error(`${e.message}\n--- tauri-driver ---\n${driverLog()}`);
    } finally {
      await closeApp(s);
    }
  });

  it("still has the profile after a restart", async () => {
    const s = await openApp();
    try {
      await s.waitFor("[data-profile]", "Smoke 1", 30_000);
      assert.deepEqual(
        (await s.invoke("profiles_list")).map((p) => p.id),
        [profileId],
      );
      // The first start's choice is kept too: no welcome dialog.
      assert.equal((await s.findAll('[role="dialog"]')).length, 0);
    } catch (e) {
      await saveScreenshot(s, "restart");
      throw e;
    } finally {
      await closeApp(s);
    }
  });
});
