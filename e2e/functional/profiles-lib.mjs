// Helpers for the "profiles" functional tests (PLAN group C, items 20-34):
// starting the app with a retry, site data written and read inside a real
// browser page, an independent RFC 6238 TOTP, and file checks for data that
// must be encrypted at rest.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { processesUnder, root, startApp, waitUntil, workRoot } from "./harness.mjs";

export { waitUntil };

/**
 * The engine copied off the slow source disk (an NTFS FUSE mount here, where
 * Node.js needed over 30 s to load camoucore while other agents ran) into an
 * AppImage-style resource tree: with APPDIR pointing at it, Tauri's
 * resource_dir() is $APPDIR/usr/lib/<product>, and the app's engine_script()
 * takes resource_dir/engine/dist/main.js before the source tree. Made (once,
 * about 150 MB) from engine/{package.json,dist,node_modules} and remade when
 * its dist/ is not byte-identical to engine/dist, so the code under test is
 * the same. PROFILES_FAST_ENGINE=0 runs the engine from the source tree.
 * Remove ~/.cache/camou-func/profiles-engine to free the space.
 */
export const fastEngineRoot = path.join(workRoot, "profiles-engine");
const PRODUCT = "Camou Manager";
let fastEngineReady;
function fastEngineEnv() {
  if (process.env.PROFILES_FAST_ENGINE === "0") return {};
  if (fastEngineReady === undefined) {
    const source = path.join(root, "engine");
    const copyOf = (base) => path.join(base, "usr", "lib", PRODUCT, "engine");
    const digest = (dir) =>
      filesUnder(dir)
        .map((f) => `${f} ${sha256(path.join(dir, f))}`)
        .sort()
        .join("\n");
    const want = digest(path.join(source, "dist"));
    const current = () => fs.existsSync(path.join(copyOf(fastEngineRoot), "dist", "main.js")) && digest(path.join(copyOf(fastEngineRoot), "dist")) === want;
    try {
      if (!current()) {
        // Built beside it and renamed into place, so parallel test files never see half a copy.
        fs.mkdirSync(workRoot, { recursive: true });
        const tmp = fs.mkdtempSync(path.join(workRoot, "profiles-engine-tmp-"));
        for (const name of ["package.json", "dist", "node_modules"]) {
          fs.cpSync(path.join(source, name), path.join(copyOf(tmp), name), { recursive: true, verbatimSymlinks: true });
        }
        fs.symlinkSync(PRODUCT, path.join(tmp, "usr", "lib", "camou-manager"));
        if (!current()) {
          fs.rmSync(fastEngineRoot, { recursive: true, force: true });
          fs.renameSync(tmp, fastEngineRoot);
        } else fs.rmSync(tmp, { recursive: true, force: true });
      }
      fastEngineReady = current();
    } catch (e) {
      console.error(`profiles: no fast engine copy (${e.message}); using engine/dist`);
      fastEngineReady = false;
    }
  }
  return fastEngineReady ? { APPDIR: fastEngineRoot } : {};
}

/**
 * startApp, tried again when the first engine call times out: on a busy
 * machine the engine (Node.js loading camoucore from a slow disk) has been
 * seen to need more than the 30 s the app gives `engine.info`.
 */
export async function start(opts) {
  opts = { ...opts, env: { ...fastEngineEnv(), ...opts?.env } };
  for (let attempt = 1; ; attempt++) {
    try {
      return await startApp(opts);
    } catch (e) {
      const transient = /did not answer engine\.info|engine_stopped|timed out waiting for (tauri-driver|nav button)/.test(e.message);
      if (!transient || attempt >= 3) throw e;
      console.error(`startApp(${opts?.name}) attempt ${attempt} failed (${e.message.split("\n")[0]}); trying again`);
    }
  }
}

/** app.open() after app.quit(), tried again (after quitting) when the engine is slow to answer. */
export async function reopen(app) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await app.open();
    } catch (e) {
      const transient = /did not answer engine\.info|engine_stopped|timed out waiting for nav button/.test(e.message);
      if (!transient || attempt >= 3) throw new Error(`reopening the app: ${e.message}\n${app.logs()}`);
      console.error(`app.open(${app.name}) attempt ${attempt} failed (${e.message.split("\n")[0]}); trying again`);
      await app.quit().catch(() => {});
    }
  }
}

/**
 * Quit as a user does (tray Quit) and let the app finish by itself. The
 * harness's app.quit() ends the WebDriver session right after asking, and
 * WebKitWebDriver then kills the app at once, before it has closed and
 * re-encrypted open profiles; this waits for the app's own exit first.
 */
export async function quitGracefully(app, timeoutMs = 180_000) {
  await app.session.run("window.__TAURI_INTERNALS__.invoke('quit_app'); return true;").catch(() => {});
  await waitUntil(() => !app.appPids().length, "the app to finish quitting by itself", timeoutMs, 500);
  await app.session.end().catch(() => {});
  app.session = null;
}

/** The app dies (SIGKILL) as in a crash; its engine and browsers end with it. */
export async function crash(app) {
  for (const pid of app.appPids()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  await waitUntil(() => !app.appPids().length, "the app to die", 15_000);
  await app.session?.end().catch(() => {});
  app.session = null;
  // The engine exits when its stdin closes, and Playwright kills the browsers it started.
  const browsers = () => processesUnder(path.join(app.data, "browsers"));
  await waitUntil(() => !browsers().length, "the profile's browser to end with the app", 30_000).catch(() => {
    for (const pid of browsers()) process.kill(pid, "SIGKILL");
  });
}

/** app.restart() with reopen's retry. */
export async function restart(app) {
  await app.quit();
  await reopen(app);
}

/** A folder of this area's own under the functional tests' work root, removed by the caller. */
export function scratchDir(label) {
  fs.mkdirSync(workRoot, { recursive: true });
  return fs.mkdtempSync(path.join(workRoot, `profiles-${label}-`));
}

/** The message of a rejected promise; fails when it resolves. */
export async function errorOf(promise, what = "the call") {
  try {
    await promise;
  } catch (e) {
    return String(e?.message ?? e);
  }
  throw new Error(`${what} was expected to fail but succeeded`);
}

/** Every regular file under `dir` (relative paths). */
export function filesUnder(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else if (e.isFile()) out.push(r);
    }
  };
  if (fs.existsSync(dir)) walk(dir, "");
  return out;
}

/** Files under `dir` whose bytes contain `needle` (a string, as UTF-8 and UTF-16LE). */
export function filesContaining(dir, needle) {
  const forms = [Buffer.from(needle, "utf8"), Buffer.from(needle, "utf16le")];
  return filesUnder(dir).filter((rel) => {
    const buf = fs.readFileSync(path.join(dir, rel));
    return forms.some((f) => buf.includes(f));
  });
}

export const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");

/** A profile's folder in a sandbox. */
export function profileDir(app, id) {
  return path.join(app.data, "profiles", id);
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/* ------------------------------------------------------------ site data in a page */

/**
 * Writes a cookie (persistent, via document.cookie), a localStorage value and
 * an IndexedDB record, each holding `tag`, on the page's origin.
 */
export async function writeSiteData(page, tag) {
  await page.evaluate(async (tag) => {
    document.cookie = `ck=${tag}; max-age=864000; path=/`;
    localStorage.setItem("ls", tag);
    await new Promise((resolve, reject) => {
      const r = indexedDB.open("camou-test", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("s");
      r.onerror = () => reject(r.error);
      r.onsuccess = () => {
        const tx = r.result.transaction("s", "readwrite");
        tx.objectStore("s").put(tag, "idb");
        tx.oncomplete = () => {
          r.result.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
    });
  }, tag);
}

/** What writeSiteData left: {cookie, local, idb} (null when missing). */
export async function readSiteData(page) {
  return page.evaluate(async () => {
    const cookie = (document.cookie.split("; ").find((c) => c.startsWith("ck=")) ?? "").slice(3) || null;
    const local = localStorage.getItem("ls");
    const idb = await new Promise((resolve) => {
      const r = indexedDB.open("camou-test", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("s");
      r.onerror = () => resolve(`open error: ${r.error}`);
      r.onsuccess = () => {
        try {
          const g = r.result.transaction("s").objectStore("s").get("idb");
          g.onsuccess = () => {
            r.result.close();
            resolve(g.result ?? null);
          };
          g.onerror = () => resolve(`get error: ${g.error}`);
        } catch (e) {
          resolve(`error: ${e}`);
        }
      };
    });
    return { cookie, local, idb };
  });
}

/** What a page sees of the fingerprint (to compare two runs of one profile). */
export async function pageFingerprint(page) {
  return page.evaluate(() => {
    let webgl = null;
    try {
      const gl = document.createElement("canvas").getContext("webgl");
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      webgl = gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    } catch {
      /* no WebGL */
    }
    return {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      cores: navigator.hardwareConcurrency,
      screen: [screen.width, screen.height],
      languages: [...navigator.languages],
      webgl,
    };
  });
}

/**
 * Opens a profile through the API, runs `fn({browser, context, page})`, then
 * closes it and waits until the app has put its data away.
 */
export async function withProfile(app, id, fn, body = {}) {
  const s = await app.launch(id, body);
  try {
    return await fn(s);
  } finally {
    await s.browser.close().catch(() => {});
    await app.stopProfile(id);
  }
}

/** Polls `get` until `ok(value)`; returns the last value either way. */
export async function eventually(get, ok, timeoutMs = 15_000) {
  let last;
  try {
    await waitUntil(async () => ok((last = await get())), "a value", timeoutMs, 300);
  } catch {
    /* the caller asserts on the value */
  }
  return last;
}

/* ------------------------------------------------------------ TOTP (RFC 4648, RFC 6238) */

export function base32Decode(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = text.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error(`not base32: ${ch}`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function base32Encode(buf) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

/** The TOTP code of a base32 secret at `time` (seconds), computed here, not by the app. */
export function totp(secret, { algorithm = "SHA1", digits = 6, period = 30, time = Date.now() / 1000 } = {}) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / period)));
  const mac = crypto.createHmac(algorithm.toLowerCase(), base32Decode(secret)).update(counter).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

/* ------------------------------------------------------------ the app's window */

/** Sets a React-controlled field's value as typing would (WebKitWebDriver sends no newlines to textareas reliably). */
export async function setFieldValue(session, element, value) {
  await session.run(
    `const el = arguments[0];
     const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
     Object.getOwnPropertyDescriptor(proto, "value").set.call(el, arguments[1]);
     el.dispatchEvent(new Event("input", { bubbles: true }));
     return true;`,
    { "element-6066-11e4-a52e-4f735466cecf": element.id },
    value,
  );
}
