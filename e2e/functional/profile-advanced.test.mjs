// M3: the camoucore options the profile form now offers, in the real browsers.
// - the profile's own prefs reach the browser; one that steers WebRTC does not
// - the profile's own switches reach the command line; a proxy switch does not
// - COOP ignored: a popup a COOP page opens to another origin stays its opener's
// - extensions may open tabs (on by default); Camouwolf's click ripple

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { startApp, waitUntil, webServer } from "./harness.mjs";
import { launchConfig, startAppRetry } from "./fingerprint-helpers.mjs";
import { writeFolder } from "./cookies-ext-lib.mjs";

let app;
let web;
const ext = {};

const coopPage = (other) => `<!doctype html><html><body>
<button id="go" onclick="window.w = window.open('${other}/plain', '_blank', 'popup')">open</button>
<p style="font-family: serif" id="text">text</p></body></html>`;

before(async () => {
  web = await webServer({
    "/coop": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cross-Origin-Opener-Policy": "same-origin" });
      res.end(coopPage(`http://localhost:${web.port}`));
    },
    "/plain": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body><p>popup</p></body></html>");
    },
  });
  app = await startAppRetry(startApp, { name: "profile-advanced" });
  // Extensions that open a tab of their own as soon as they run.
  const pkg = path.join(app.work, "packages");
  const opener = (marker) => `(globalThis.browser ?? chrome).tabs.create({ url: "${web.url}/ext-opened?m=${marker}" });`;
  const wolfDir = writeFolder(path.join(pkg, "tab-wolf"), {
    "manifest.json": JSON.stringify({ manifest_version: 3, name: "Tab Opener Wolf", version: "1.0.0", background: { service_worker: "bg.js" } }),
    "bg.js": opener("wolf"),
  });
  const catDir = writeFolder(path.join(pkg, "tab-cat"), {
    "manifest.json": JSON.stringify({ manifest_version: 2, name: "Tab Opener Cat", version: "1.0.0", background: { scripts: ["bg.js"] }, browser_specific_settings: { gecko: { id: "tab-opener@profile-advanced.test" } } }),
    "bg.js": opener("cat"),
  });
  const add = (p) => app.invoke("extensions_add", { input: { source: "file", ref: "", path: p, engine: null, replace: null } });
  ext.wolf = (await add(wolfDir)).id;
  ext.cat = (await add(catDir)).id;
});

/** Requests the test extension made from the profile's browser, by marker. */
const extOpened = (marker) => web.requests.filter((r) => r.url.startsWith(`/ext-opened?m=${marker}`)).length;

after(async () => {
  await app?.stop();
  await web?.close();
});

/** Opens the profile, reads what the checks need, closes it. */
async function visit(id, marker) {
  const before = extOpened(marker);
  const s = await app.launch(id);
  try {
    const config = launchConfig(app, id);
    const page = s.page;
    await page.goto(`${web.url}/coop`);
    const info = await page.evaluate(() => ({
      wasm: typeof WebAssembly,
      rtc: typeof RTCPeerConnection,
      fontSize: getComputedStyle(document.getElementById("text")).fontSize,
    }));
    await page.click("#go");
    // The popup loads its other-origin page; under COOP the opener loses it.
    await page.waitForTimeout(3000);
    info.popupClosed = await page.evaluate(() => (window.w ? window.w.closed : "no popup"));
    // The extension's tab, if it may open one.
    info.extTab = await waitUntil(() => extOpened(marker) > before, "the extension's tab", 15_000).then(
      () => true,
      () => false,
    );
    return { config, info };
  } finally {
    await s.browser.close().catch(() => {});
    await app.stopProfile(id);
  }
}

describe("profile-advanced camoucat", () => {
  const c = {};
  it("opens a profile with its own prefs and switches, COOP ignored, and one with the defaults", { timeout: 300_000 }, async () => {
    const own = await app.createProfile({
      engine: "camoucat",
      os: "linux",
      extensions: [ext.cat],
      fingerprintOptions: {
        blockWebrtc: true,
        disableCoop: true,
        extraArgs: ["-purgecaches", "--proxy-server=203.0.113.9:8080"],
        extraPrefs: { "javascript.options.wasm": false, "media.peerconnection.enabled": true },
      },
    });
    const plain = await app.createProfile({ engine: "camoucat", os: "linux", extensions: [ext.cat], fingerprintOptions: { addonTabs: false } });
    c.own = await visit(own.id, "cat");
    c.plain = await visit(plain.id, "cat");
  });

  it("a pref of the profile's own reaches the page (WebAssembly off)", () => {
    assert.ok(c.own, "opened");
    assert.equal(c.own.info.wasm, "undefined");
    assert.equal(c.plain.info.wasm, "object", "the default profile keeps WebAssembly");
  });

  it("a pref that would turn WebRTC back on is left out: WebRTC stays blocked", () => {
    assert.equal(c.own.info.rtc, "undefined");
  });

  it("a switch of the profile's own is on the command line; the proxy switch is not", () => {
    const argv = c.own.config?.cmdline ?? [];
    assert.ok(argv.includes("-purgecaches"), argv.join(" "));
    assert.ok(!argv.some((a) => a.includes("proxy-server")), argv.join(" "));
  });

  it("COOP ignored: Firefox is told so; the default profile keeps it", () => {
    // camoucore hands Firefox its prefs in CAMOU_PREFS_<n>.
    const pref = (v) => v.config?.prefs?.["browser.tabs.remote.useCrossOriginOpenerPolicy"];
    assert.equal(pref(c.own), false, JSON.stringify(c.own.config?.prefs ?? null).slice(0, 400));
    assert.notEqual(pref(c.plain), false);
  });

  it("an extension opens its tab by default, and cannot when turned off", () => {
    assert.equal(c.own.config?.config?.allowAddonNewtab, true);
    assert.equal(c.own.info.extTab, true, "the extension's tab opened");
    assert.notEqual(c.plain.config?.config?.allowAddonNewtab, true);
    assert.equal(c.plain.info.extTab, false, "no tab with the switch off");
  });
});

describe("profile-advanced camouwolf", () => {
  const c = {};
  it("opens a profile with its own prefs and switches, COOP ignored, click ripple on, and one with the defaults", { timeout: 300_000 }, async () => {
    const own = await app.createProfile({
      engine: "camouwolf",
      os: "linux",
      extensions: [ext.wolf],
      fingerprintOptions: {
        disableCoop: true,
        showCursor: true,
        extraArgs: ["--no-pings", "--proxy-server=203.0.113.9:8080", "--remote-debugging-port=9333"],
        extraPrefs: { webkit: { webprefs: { default_font_size: 24 } }, "webrtc.ip_handling_policy": "default_public_and_private_interfaces" },
      },
    });
    const plain = await app.createProfile({ engine: "camouwolf", os: "linux", extensions: [ext.wolf], fingerprintOptions: { addonTabs: false } });
    c.own = await visit(own.id, "wolf");
    c.plain = await visit(plain.id, "wolf");
  });

  it("a Preferences key of the profile's own reaches the page (default font size 24)", () => {
    assert.ok(c.own, "opened");
    assert.equal(c.own.info.fontSize, "24px");
    assert.equal(c.plain.info.fontSize, "16px");
  });

  it("a switch of the profile's own is on the command line; the proxy and DevTools switches are not", () => {
    // Chromium rewrites its command line as one string.
    const argv = (c.own.config?.cmdline ?? []).join(" ").split(/\s+/);
    assert.ok(argv.includes("--no-pings"), argv.join(" "));
    assert.ok(!argv.some((a) => a.includes("203.0.113.9")), argv.join(" "));
    assert.ok(!argv.includes("--remote-debugging-port=9333"), argv.join(" "));
  });

  it("COOP ignored: the popup stays its opener's; with the default it is cut off", () => {
    assert.equal(c.own.info.popupClosed, false, JSON.stringify(c.own.info));
    assert.equal(c.plain.info.popupClosed, true, JSON.stringify(c.plain.info));
  });

  it("an extension opens its tab by default, and cannot when turned off", () => {
    assert.equal(c.own.info.extTab, true, "the extension's tab opened");
    assert.equal(c.plain.info.extTab, false, "no tab with the switch off");
  });
});

for (const engine of ["camoucat", "camouwolf"]) {
  describe(`profile-advanced ${engine}: a GPU picked from the list`, () => {
    const c = {};
    it("lists the GPUs recorded for Windows and opens a profile drawn for one of them", { timeout: 300_000 }, async () => {
      c.list = await app.invoke("engine_call", { method: "fingerprint.gpus", params: { engine, os: "windows" } });
      assert.ok(Array.isArray(c.list) && c.list.length > 1, JSON.stringify(c.list).slice(0, 300));
      // Not the first: the draw would often land there anyway.
      c.gpu = c.list[Math.floor(c.list.length / 2)];
      const p = await app.createProfile({ engine, os: "windows", fingerprintOptions: { gpu: c.gpu } });
      c.profile = p;
      const s = await app.launch(p.id);
      try {
        await s.page.goto(`${web.url}/plain`);
        c.page = await s.page.evaluate(() => {
          const gl = document.createElement("canvas").getContext("webgl");
          const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
          return ext ? { vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL), renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) } : null;
        });
      } finally {
        await s.browser.close().catch(() => {});
        await app.stopProfile(p.id);
      }
    });

    it("the page reports the GPU picked", () => {
      assert.ok(c.page, "WebGL answered");
      const strip = (r) => String(r).replace(/, or similar$/, "");
      assert.equal(strip(c.page.renderer), strip(c.gpu.renderer), JSON.stringify(c.page));
      assert.equal(c.page.vendor, c.gpu.vendor);
    });

    it("the profile's summary shows it too", async () => {
      const p = await app.profile(c.profile.id);
      const renderer = String(p.fingerprint?.gpu?.renderer ?? "").replace(/, or similar$/, "");
      assert.equal(renderer, String(c.gpu.renderer).replace(/, or similar$/, ""), JSON.stringify(p.fingerprint ?? null).slice(0, 400));
    });
  });
}
