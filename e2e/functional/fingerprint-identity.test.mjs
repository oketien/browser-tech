// Fingerprint, what sites really get (PLAN D: 35, 37; the launch itself).
// For each engine and a few target OSes: the values the app stores and shows
// for a profile (profiles_list fingerprint, the details panel) against what a
// page reads in the real browser and what the browser sends; the page's
// identity against itself; and the same identity after a reload and after
// closing and opening the profile again.
//
// The sandbox has no GeoIP database, so "auto" time zone and language follow
// this computer at launch (the app warns about it: profiles://notice
// geoip_missing). The X display is 1280x800.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { startApp, webServer } from "./harness.mjs";
import { diffKeys, events, launchConfig, listen, probe, probeRoutes, record, stableView, startAppRetry } from "./fingerprint-helpers.mjs";

const CASES = [
  { key: "cat-linux", engine: "camoucat", os: "linux" },
  { key: "cat-windows", engine: "camoucat", os: "windows" },
  { key: "cat-macos", engine: "camoucat", os: "macos" },
  { key: "wolf-linux", engine: "camouwolf", os: "linux" },
  { key: "wolf-windows", engine: "camouwolf", os: "windows" },
];

// Families a page must not find, by the identity's OS: another OS's fonts and
// the one family installed here that neither browser bundles.
const HOST_ONLY = ["JetBrains Mono NL"];
const ABSENT = {
  linux: ["Segoe UI", "Calibri", "Consolas", "Bahnschrift", "Menlo", "Helvetica Neue", "Lucida Grande", "Geneva", ...HOST_ONLY],
  windows: ["Cantarell", "Ubuntu", "Nimbus Sans", "C059", "URW Bookman", "Menlo", "Helvetica Neue", "Lucida Grande", "Geneva", ...HOST_ONLY],
  macos: ["Cantarell", "Ubuntu", "Nimbus Sans", "C059", "DejaVu Sans", "Segoe UI", "Calibri", "Consolas", "Bahnschrift", ...HOST_ONLY],
};
const MAYBE = ["Arial", "Times New Roman", "Courier New", "DejaVu Sans", "Liberation Mono", "Noto Sans", "Tahoma", "Verdana"];

const UA_OS = { linux: /X11; (Ubuntu; )?Linux/, windows: /Windows NT 10\.0/, macos: /Macintosh; Intel Mac OS X/ };
const PLATFORM = { linux: /^Linux/, windows: /^Win32$/, macos: /^MacIntel$/ };
const CH_PLATFORM = { linux: "Linux", windows: "Windows", macos: "macOS" };

let app;
let web;
let builds = {};
const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function headersOf(tag) {
  const r = web.requests.find((x) => x.url.includes(`tag=${encodeURIComponent(tag)}`));
  return r ? r.headers : null;
}

async function reprobe(page) {
  await page.reload({ waitUntil: "load", timeout: 60_000 });
  await page.waitForSelector("#out[data-done='1']", { state: "attached", timeout: 60_000 });
  return JSON.parse(await page.textContent("#out"));
}

async function closeProfile(s, id) {
  await s.browser.close().catch(() => {});
  await app.stopProfile(id);
}

function major(ua) {
  const m = /(?:Firefox|Chrome)\/(\d+)/.exec(ua ?? "");
  return m ? Number(m[1]) : null;
}

function need(c) {
  if (!c.p1) throw new Error(`no page data for ${c.key}: the launch test above failed (${c.error ?? "not run"})`);
}

before(async () => {
  web = await webServer(probeRoutes());
  app = await startAppRetry(startApp, { name: "fingerprint-identity" });
  await listen(app, ["profiles://notice"]);
  for (const engine of ["camoucat", "camouwolf"]) {
    const list = await app.engine("browsers.installed", { engine });
    if (Array.isArray(list) && list.length) builds[engine] = list[0];
  }
});

after(async () => {
  if (process.env.FP_REPORT) {
    fs.mkdirSync(path.dirname(process.env.FP_REPORT), { recursive: true });
    fs.writeFileSync(process.env.FP_REPORT, JSON.stringify(CASES, null, 1));
  }
  await app?.stop();
  await web?.close();
});

for (const c of CASES) {
  describe(`fingerprint-identity ${c.key}`, () => {
    it("creates the profile, opens it twice and reads the identity in the page", { timeout: 600_000 }, async () => {
      try {
        const fonts = [...new Set([...ABSENT[c.os], ...MAYBE])];
        const p = await app.createProfile({ engine: c.engine, os: c.os });
        c.id = p.id;
        c.profile = p;
        c.summary = p.fingerprint;
        c.record = record(app, p.id);
        c.launchMs = [];
        let t = Date.now();
        let s = await app.launch(p.id);
        c.launchMs.push(Date.now() - t);
        c.launch1 = launchConfig(app, p.id);
        c.p1 = await probe(s.page, web.url, { fonts, tag: `${c.key}-1` });
        c.h1 = headersOf(`${c.key}-1`);
        c.p1r = await reprobe(s.page);
        // The same page from another site (localhost): tells a per-site canvas key.
        c.p1site = await probe(s.page, web.url.replace("127.0.0.1", "localhost"), { fonts: [], tag: `${c.key}-1site` });
        await closeProfile(s, p.id);
        t = Date.now();
        s = await app.launch(p.id);
        c.launchMs.push(Date.now() - t);
        c.p2 = await probe(s.page, web.url, { fonts, tag: `${c.key}-2` });
        c.h2 = headersOf(`${c.key}-2`);
        await closeProfile(s, p.id);
        c.after = await app.profile(p.id);
        console.log(`# ${c.key}: launches ${c.launchMs.join(" ms, ")} ms; stored UA ${c.summary?.userAgent}; page UA ${c.p1.userAgent}`);
      } catch (e) {
        c.error = String(e.message).split("\n")[0];
        throw e;
      }
    });

    it("the page's identity agrees with itself and with the HTTP request", () => {
      need(c);
      const p = c.p1;
      assert.ok(c.h1, "the probe request reached the test server");
      assert.equal(c.h1["user-agent"], p.userAgent, "User-Agent header = navigator.userAgent");
      assert.match(p.userAgent, UA_OS[c.os], `the UA claims ${c.os}`);
      assert.match(p.platform, PLATFORM[c.os], `navigator.platform fits ${c.os}`);
      assert.equal(p.webdriver, false, "navigator.webdriver is false");
      const acceptFirst = (c.h1["accept-language"] ?? "").split(",")[0].split(";")[0];
      assert.equal(acceptFirst, p.languages[0], "Accept-Language starts with navigator.languages[0]");
      if (c.engine === "camoucat") {
        assert.equal(p.uaData, null, "Firefox has no navigator.userAgentData");
        assert.ok(p.oscpu, "Firefox has navigator.oscpu");
        assert.ok(p.userAgent.startsWith(`Mozilla/${p.appVersion.split(" ")[0]}`), "appVersion fits the UA");
      } else {
        assert.ok(p.uaData, "Chromium has navigator.userAgentData");
        assert.equal(p.uaData.platform, CH_PLATFORM[c.os], "userAgentData.platform fits the OS");
        const brand = p.uaData.brands.find((b) => /Chrom/.test(b.brand));
        assert.ok(brand, `a Chromium/Chrome brand: ${JSON.stringify(p.uaData.brands)}`);
        assert.equal(Number(brand.version), major(p.userAgent), "the brand's version is the UA's");
        assert.equal(Number(String(p.uaData.high.uaFullVersion).split(".")[0]), major(p.userAgent), "uaFullVersion fits the UA");
        assert.ok(c.h1["sec-ch-ua"], "Sec-CH-UA is sent");
        assert.ok(c.h1["sec-ch-ua"].includes(`v="${major(p.userAgent)}"`), `Sec-CH-UA names the UA's version: ${c.h1["sec-ch-ua"]}`);
        assert.equal(c.h1["sec-ch-ua-platform"], `"${CH_PLATFORM[c.os]}"`, "Sec-CH-UA-Platform fits the OS");
        assert.equal(c.h1["sec-ch-ua-mobile"], "?0");
      }
      assert.ok(p.window.outerWidth <= p.screen.width && p.window.outerHeight <= p.screen.height, `the window fits the screen: ${JSON.stringify(p.window)} in ${JSON.stringify(p.screen)}`);
      assert.ok(p.screen.availWidth <= p.screen.width && p.screen.availHeight <= p.screen.height, "the available screen fits the screen");
    });

    it("the browser version sites get is the installed build's", () => {
      need(c);
      const build = builds[c.engine];
      assert.ok(build, `browsers.installed lists ${c.engine}: ${JSON.stringify(Object.keys(builds))}`);
      const want = Number(String(build.version).split(".")[0]);
      assert.equal(major(c.p1.userAgent), want, `UA ${c.p1.userAgent} vs installed ${build.version}`);
    });

    it("the profile's OS is the OS the page shows", () => {
      need(c);
      assert.equal(c.profile.os, c.os, "profiles_list os");
      assert.equal(c.summary?.os ?? c.profile.os, c.os, "the stored fingerprint's OS");
    });

    it("the User-Agent the app shows for the profile is the one sites get", () => {
      need(c);
      assert.equal(
        c.summary.userAgent,
        c.p1.userAgent,
        `BUG: the profile shows (profiles_list fingerprint.userAgent, details panel, list tooltip) "${c.summary.userAgent}" ` +
          `but navigator.userAgent and the User-Agent header are "${c.p1.userAgent}": camoucore rewrites the version (and for Linux adds "Ubuntu;") at launch`,
      );
    });

    it("the CPU cores (and memory) the app shows are what sites get", () => {
      need(c);
      const shown = { cores: c.summary.cores, memory: c.summary.memory ?? null };
      const seen = { cores: c.p1.hardwareConcurrency, memory: c.p1.deviceMemory ?? null };
      assert.deepEqual(seen, shown, `BUG: the profile shows ${JSON.stringify(shown)} but pages read ${JSON.stringify(seen)} (navigator.hardwareConcurrency/deviceMemory)`);
    });

    it("the screen, pixel ratio and window the app shows are what sites get", () => {
      need(c);
      const shown = { screen: `${c.summary.screen.width}x${c.summary.screen.height}`, dpr: c.summary.devicePixelRatio ?? 1, window: `${c.summary.window.width}x${c.summary.window.height}` };
      const seen = { screen: `${c.p1.screen.width}x${c.p1.screen.height}`, dpr: c.p1.window.devicePixelRatio, window: `${c.p1.window.outerWidth}x${c.p1.window.outerHeight}` };
      assert.deepEqual(seen, shown, `BUG: the profile shows ${JSON.stringify(shown)} but pages read ${JSON.stringify(seen)} (the X display is 1280x800)`);
    });

    it("the GPU the app shows is what WebGL reports", () => {
      need(c);
      assert.ok(c.p1.webgl && !c.p1.webgl.error, `WebGL works: ${JSON.stringify(c.p1.webgl)}`);
      assert.equal(c.p1.webgl.unmaskedRenderer, c.summary.gpu.renderer, "UNMASKED_RENDERER_WEBGL");
      assert.equal(c.p1.webgl.unmaskedVendor, c.summary.gpu.vendor, "UNMASKED_VENDOR_WEBGL");
      assert.deepEqual(
        { renderer: c.p1.webgl2?.unmaskedRenderer, vendor: c.p1.webgl2?.unmaskedVendor },
        { renderer: c.p1.webgl.unmaskedRenderer, vendor: c.p1.webgl.unmaskedVendor },
        "WebGL2 names the same GPU",
      );
    });

    it("the languages the app shows are what sites get", () => {
      need(c);
      assert.deepEqual(
        c.p1.languages,
        c.summary.languages,
        `BUG: the profile shows languages ${JSON.stringify(c.summary.languages)} but pages read ${JSON.stringify(c.p1.languages)} ` +
          `(Accept-Language "${c.h1?.["accept-language"]}"); with language "auto" and no GeoIP the launch uses this computer's`,
      );
    });

    it("time zone: auto without GeoIP follows this computer, Intl and Date agree, and the app warns", async () => {
      need(c);
      assert.equal(c.p1.timezone, hostZone, "Intl time zone");
      const offset = -Math.round((new Date().getTimezoneOffset() || 0));
      assert.equal(-c.p1.tzOffset, offset, "Date.getTimezoneOffset() agrees with the zone");
      const notices = (await events(app, "profiles://notice")).filter((e) => e.payload?.id === c.id);
      assert.ok(
        notices.some((e) => e.payload.kind === "geoip_missing"),
        `a geoip_missing notice for the profile at launch: ${JSON.stringify(notices.map((e) => e.payload.kind))}`,
      );
    });

    it("fonts: no font of another OS or of this computer only reaches the page", () => {
      need(c);
      const leaked = ABSENT[c.os].filter((f) => c.p1.fonts[f]);
      assert.deepEqual(leaked, [], `fonts a ${c.os} identity must not have: ${JSON.stringify(c.p1.fonts)}`);
    });

    it("reload and reopen give the same identity, canvas readback aside (item 37)", () => {
      need(c);
      const view = (x) => {
        const v = stableView(x);
        delete v.canvasHash;
        if (v.webgl) delete v.webgl.renderHash;
        if (v.webgl2) delete v.webgl2.renderHash;
        return v;
      };
      const a = view(c.p1);
      assert.deepEqual(diffKeys(a, view(c.p1r)), [], "after a reload");
      const d = diffKeys(a, view(c.p2));
      assert.deepEqual(
        d,
        [],
        `after closing and opening again: ${d.map((k) => `${k}: ${JSON.stringify(a[k])?.slice(0, 160)} -> ${JSON.stringify(view(c.p2)[k])?.slice(0, 160)}`).join("; ")}`,
      );
    });

    it("the canvas reads the same in one page, after a reload and after reopening (item 37)", () => {
      need(c);
      const seen = {
        twiceInOnePage: [c.p1.canvasHash, c.p1.canvasHashAgain, c.p1.canvasHashLate],
        reload: c.p1r.canvasHash,
        reopen: c.p2.canvasHash,
        shapesOnly: [c.p1.canvasShapesHash, c.p2.canvasShapesHash],
        otherSite: c.p1site.canvasHash,
        webglReadPixels: [c.p1.webgl?.renderHash, c.p2.webgl?.renderHash],
      };
      const same = new Set([...seen.twiceInOnePage, seen.reload, seen.reopen]).size === 1;
      assert.ok(same, `BUG: the canvas fingerprint is not fixed for the profile: ${JSON.stringify(seen)}`);
    });
  });
}

describe("fingerprint-identity camouwolf: navigator.deviceMemory across launches (item 37)", () => {
  it("five launches report the stored memory every time", { timeout: 500_000 }, async () => {
    // A profile whose drawn memory is not Chrome's cap (8 GB) shows a redraw at once.
    let p;
    for (let i = 0; i < 8; i++) {
      p = await app.createProfile({ engine: "camouwolf", os: "windows" });
      if (p.fingerprint.memory && p.fingerprint.memory < 8) break;
    }
    const seen = [];
    for (let i = 0; i < 5; i++) {
      const s = await app.launch(p.id);
      try {
        await s.page.goto(`${web.url}/mem-${i}`);
        seen.push(await s.page.evaluate(() => ({ memory: navigator.deviceMemory, cores: navigator.hardwareConcurrency })));
      } finally {
        await closeProfile(s, p.id);
      }
    }
    const memories = seen.map((x) => x.memory);
    assert.deepEqual(
      [...new Set(memories)],
      [p.fingerprint.memory],
      `BUG: navigator.deviceMemory over ${memories.length} launches: ${JSON.stringify(memories)}; the profile shows ${p.fingerprint.memory} GB ` +
        `(drawn with ${p.fingerprint.cores} cores; pages get ${seen[0].cores}, so camoucore draws the memory again, unseeded, at every launch)`,
    );
  });
});
