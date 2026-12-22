// Fingerprint options (PLAN 19 options as the fingerprint uses them, D 35, 36,
// 38, 39, 40): what the profile form sets, checked in the real browsers.
// - language, time zone and location set by hand, location blocked
// - values set by hand (overrides), CPU cores (Camouwolf), CPU maker, screen limits
// - real-device presets (Camoucat)
// - the fingerprint check and launch blocking
// - regenerate keeping chosen groups
// - block WebRTC, images, WebGL; canvas noise off; passthrough

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { startApp, webServer } from "./harness.mjs";
import { imageRoutes, launchConfig, probe, probeRoutes, record, startAppRetry } from "./fingerprint-helpers.mjs";

let app;
let web;
const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const ENGINES = ["camoucat", "camouwolf"];
const IP = /(^|[\s:])((25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3})(\s|$)/;

/** Open the profile, read the page (and what else `extra` wants), close it. */
async function visit(id, { tag, geo = false, webrtc = false, fonts = [], extra } = {}) {
  const t = Date.now();
  const s = await app.launch(id);
  const ms = Date.now() - t;
  try {
    const config = launchConfig(app, id);
    const page = await probe(s.page, web.url, { tag, geo, webrtc, fonts });
    const headers = web.requests.find((r) => r.url.includes(`tag=${encodeURIComponent(tag)}`))?.headers ?? null;
    const more = extra ? await extra(s) : null;
    return { page, headers, config, ms, more };
  } finally {
    await s.browser.close().catch(() => {});
    await app.stopProfile(id);
  }
}

async function create(settings) {
  return app.createProfile(settings);
}

before(async () => {
  web = await webServer({ ...probeRoutes(), ...imageRoutes() });
  app = await startAppRetry(startApp, { name: "fingerprint-options" });
});

after(async () => {
  await app?.stop();
  await web?.close();
});

for (const engine of ENGINES) {
  describe(`fingerprint-options ${engine}: language, time zone and location set by hand, values set by hand`, () => {
    const c = {};
    it("opens a profile with fr-FR, America/New_York, a location in Paris and 6 cores set by hand", { timeout: 300_000 }, async () => {
      const p = await create({
        engine,
        os: "linux",
        locale: { mode: "manual", value: "fr-FR" },
        timezone: { mode: "manual", value: "America/New_York" },
        geolocation: { mode: "manual", latitude: 48.8566, longitude: 2.3522, accuracy: 30 },
        fingerprintOptions: { overrides: { "navigator.hardwareConcurrency": 6 } },
      });
      c.p = p;
      c.v = await visit(p.id, { tag: `${engine}-manual`, geo: true });
    });

    it("the page speaks the language set by hand (navigator, Intl, Accept-Language)", () => {
      assert.ok(c.v, "opened");
      const { page, headers } = c.v;
      assert.equal(page.languages[0], "fr-FR", `navigator.languages ${JSON.stringify(page.languages)}`);
      // Chromium's Intl default is its UI locale ("fr"), as in a real French Chrome.
      assert.equal(page.intlLocale.split("-")[0], "fr", `Intl locale ${page.intlLocale}`);
      assert.match(headers?.["accept-language"] ?? "", /^fr-FR/, "Accept-Language");
    });

    it("the page is in the time zone set by hand (Intl and Date offsets)", () => {
      assert.ok(c.v, "opened");
      const { page } = c.v;
      assert.equal(page.timezone, "America/New_York");
      assert.equal(page.tzOffsetJan, 300, "January offset (EST)");
      assert.equal(page.tzOffsetJul, 240, "July offset (EDT)");
    });

    it("the page gets the location set by hand, without a prompt", () => {
      assert.ok(c.v, "opened");
      const { page } = c.v;
      assert.ok(page.geo && page.geo.latitude !== undefined, `getCurrentPosition answered: ${JSON.stringify(page.geo)} (permission ${page.geoPermission})`);
      assert.ok(Math.abs(page.geo.latitude - 48.8566) < 0.01 && Math.abs(page.geo.longitude - 2.3522) < 0.01, JSON.stringify(page.geo));
    });

    it("a value set by hand (navigator.hardwareConcurrency 6) is what the page reads", () => {
      assert.ok(c.v, "opened");
      assert.equal(c.v.page.hardwareConcurrency, 6);
    });
  });

  describe(`fingerprint-options ${engine}: block location, WebRTC and images; canvas noise off`, () => {
    const c = {};
    it("opens a profile with those options twice", { timeout: 300_000 }, async () => {
      const p = await create({
        engine,
        os: "linux",
        geolocation: { mode: "block" },
        fingerprintOptions: { blockWebrtc: true, blockImages: true, canvasNoise: false },
      });
      c.p = p;
      const imgCheck = async (s) => {
        const before = web.requests.filter((r) => r.url.startsWith("/pixel.png")).length;
        await s.page.goto(`${web.url}/imgpage`, { waitUntil: "load" });
        await s.page.waitForSelector("#out[data-done='1']", { state: "attached", timeout: 20_000 });
        const r = JSON.parse(await s.page.textContent("#out"));
        return { ...r, requested: web.requests.filter((x) => x.url.startsWith("/pixel.png")).length - before };
      };
      c.v1 = await visit(p.id, { tag: `${engine}-block-1`, geo: true, webrtc: true, extra: imgCheck });
      c.v2 = await visit(p.id, { tag: `${engine}-block-2` });
    });

    it("location blocked: the page is denied", () => {
      assert.ok(c.v1, "opened");
      const { page } = c.v1;
      // A user who blocks location in a real browser still has navigator.geolocation; it answers PERMISSION_DENIED.
      assert.ok(
        page.geo?.error && /code 1/.test(page.geo.error),
        `BUG: blocking location should deny it (code 1) like a real browser, got ${JSON.stringify(page.geo)} (permission ${page.geoPermission})`,
      );
    });

    it("WebRTC blocked: no ICE candidate carries an IP address", () => {
      assert.ok(c.v1, "opened");
      const w = c.v1.page.webrtc;
      const leaking = (w.candidates ?? []).filter((x) => IP.test(x) && !/\s0\.0\.0\.0\s/.test(x));
      assert.deepEqual(leaking, [], `candidates: ${JSON.stringify(w)}`);
    });

    it("images blocked: the image is not loaded (nor requested)", () => {
      assert.ok(c.v1, "opened");
      const img = c.v1.more;
      assert.equal(img.naturalWidth, 0, JSON.stringify(img));
      assert.equal(img.requested, 0, `requests for the image: ${img.requested}`);
    });

    it("canvas noise off: the canvas reads the same in one page and after reopening", () => {
      assert.ok(c.v1 && c.v2, "opened twice");
      const seen = [c.v1.page.canvasHash, c.v1.page.canvasHashAgain, c.v1.page.canvasHashLate, c.v2.page.canvasHash];
      assert.equal(
        new Set(seen).size,
        1,
        `BUG: with "Canvas noise: Off" the canvas still changes: ${JSON.stringify({ seen, shapesOnly: [c.v1.page.canvasShapesHash, c.v2.page.canvasShapesHash] })}`,
      );
    });
  });

  describe(`fingerprint-options ${engine}: WebGL off`, () => {
    it("the page has no WebGL", { timeout: 300_000 }, async () => {
      const p = await create({ engine, os: "linux", fingerprintOptions: { blockWebgl: true } });
      const v = await visit(p.id, { tag: `${engine}-nowebgl` });
      assert.equal(v.page.webgl, null, `webgl: ${JSON.stringify(v.page.webgl)}`);
      assert.equal(v.page.webgl2, null, `webgl2: ${JSON.stringify(v.page.webgl2)}`);
    });
  });

  describe(`fingerprint-options ${engine}: passthrough (this machine's real identity)`, () => {
    it("the page sees this computer, the same at every launch", { timeout: 300_000 }, async () => {
      const p = await create({ engine, os: "linux", fingerprintOptions: { passthrough: true } });
      const a = await visit(p.id, { tag: `${engine}-pass-1` });
      const b = await visit(p.id, { tag: `${engine}-pass-2` });
      const seen = [a, b].map((v) => ({ ua: v.page.userAgent, platform: v.page.platform, cores: v.page.hardwareConcurrency, zone: v.page.timezone }));
      for (const s of seen) {
        assert.match(s.ua, /X11; (Ubuntu; )?Linux x86_64/, `BUG: passthrough must show this Linux computer, the page got ${JSON.stringify(seen)}`);
        assert.match(s.platform, /^Linux/, JSON.stringify(seen));
        assert.equal(s.zone, hostZone, JSON.stringify(seen));
      }
      assert.deepEqual(seen[1], seen[0], "the same real identity at every launch");
    });
  });

  describe(`fingerprint-options ${engine}: screen limits`, () => {
    it("every fingerprint drawn with screen limits stays within them, stored and in the page", { timeout: 300_000 }, async () => {
      const limits = { minWidth: 1024, maxWidth: 1280, minHeight: 720, maxHeight: 800 };
      const inside = (w, h) => w >= limits.minWidth && w <= limits.maxWidth && h >= limits.minHeight && h <= limits.maxHeight;
      const drawn = [];
      let first = null;
      for (let i = 0; i < 4; i++) {
        const p = await create({ engine, os: "windows", fingerprintOptions: { screen: limits } });
        first ??= p;
        drawn.push(`${p.fingerprint.screen.width}x${p.fingerprint.screen.height}`);
      }
      const v = await visit(first.id, { tag: `${engine}-screen` });
      const page = `${v.page.screen.width}x${v.page.screen.height}`;
      const outside = drawn.filter((s) => !inside(...s.split("x").map(Number)));
      assert.deepEqual(outside, [], `BUG: screens drawn outside the limits ${JSON.stringify(limits)}: ${JSON.stringify(drawn)}`);
      assert.ok(inside(v.page.screen.width, v.page.screen.height), `the page's screen ${page} is within the limits (stored ${drawn[0]})`);
    });
  });

  describe(`fingerprint-options ${engine}: CPU maker`, () => {
    it("CPU maker AMD: what the browser is told and what the page reads", { timeout: 300_000 }, async () => {
      const seen = [];
      for (let i = 0; i < 3; i++) {
        const p = await create({ engine, os: "windows", fingerprintOptions: { cpu: { manufacturer: "amd" } } });
        const v = await visit(p.id, { tag: `${engine}-amd-${i}` });
        seen.push({
          stored: p.fingerprint.gpu,
          maker: v.config?.config?.["cpu:manufacturer"] ?? null,
          arch: v.config?.config?.["cpu:arch"] ?? v.page.uaData?.high?.architecture ?? null,
          gpu: v.page.webgl?.unmaskedRenderer,
        });
      }
      if (engine === "camoucat") {
        assert.deepEqual(
          seen.map((s) => s.maker),
          ["amd", "amd", "amd"],
          `BUG: Camoucat profiles drawn with CPU maker AMD are launched as: ${JSON.stringify(seen)}`,
        );
      } else {
        // Chromium shows no CPU maker; an AMD machine has no Intel graphics.
        const intel = seen.filter((s) => /Intel/i.test(s.gpu ?? ""));
        assert.deepEqual(intel, [], `AMD CPU with Intel graphics: ${JSON.stringify(seen)}`);
      }
    });
  });
}

describe("fingerprint-options camouwolf: CPU cores and Windows on ARM", () => {
  it("CPU cores 4: the fingerprint and the page report exactly 4 (the form says so)", { timeout: 300_000 }, async () => {
    const stored = [];
    let p;
    for (let i = 0; i < 3; i++) {
      p = await create({ engine: "camouwolf", os: "windows", fingerprintOptions: { cores: 4 } });
      stored.push(p.fingerprint.cores);
    }
    const v = await visit(p.id, { tag: "wolf-cores" });
    assert.deepEqual(stored, [4, 4, 4], `BUG: profiles drawn with CPU cores 4 store ${JSON.stringify(stored)} cores (page of the last: ${v.page.hardwareConcurrency})`);
    assert.equal(
      v.page.hardwareConcurrency,
      4,
      `BUG: the form's hint says "The drawn fingerprint reports exactly this many cores" but navigator.hardwareConcurrency is ${v.page.hardwareConcurrency} (this computer: ${os.cpus().length})`,
    );
  });

  it("CPU maker Qualcomm: an ARM Windows machine (Client Hints architecture arm, Qualcomm graphics)", { timeout: 300_000 }, async () => {
    const p = await create({ engine: "camouwolf", os: "windows", fingerprintOptions: { cpu: { manufacturer: "qualcomm" } } });
    const v = await visit(p.id, { tag: "wolf-arm" });
    const seen = { stored: p.fingerprint.gpu, gpu: v.page.webgl?.unmaskedRenderer, arch: v.page.uaData?.high?.architecture, bitness: v.page.uaData?.high?.bitness, ua: v.page.userAgent, archHeader: v.headers?.["sec-ch-ua-arch"] ?? null };
    assert.match(String(seen.gpu), /Qualcomm|Adreno/i, `graphics: ${JSON.stringify(seen)}`);
    assert.equal(seen.arch, "arm", `BUG: Qualcomm graphics on an x86 machine: ${JSON.stringify(seen)}`);
  });
});

describe("fingerprint-options camoucat: real-device presets (item 36)", () => {
  it("a chosen preset is what the page shows", { timeout: 300_000 }, async () => {
    const list = await app.engine("fingerprint.presets", { os: "windows" });
    assert.ok(list.length > 0, "presets for Windows");
    const pick = list[Math.min(3, list.length - 1)];
    const p = await create({ engine: "camoucat", os: "windows", fingerprintOptions: { source: "preset", preset: { os: "windows", index: pick.index } } });
    const preset = record(app, p.id).$preset;
    assert.ok(preset && typeof preset === "object", "fingerprint.json holds the preset");
    assert.equal(String(preset.webgl?.unmaskedRenderer ?? "").replace(/, or similar$/, ""), pick.gpu, "the chosen preset's GPU");
    assert.equal(preset.navigator?.userAgent, pick.userAgent, "the chosen preset's UA");
    const v = await visit(p.id, { tag: "cat-preset" });
    const major = (ua) => /Firefox\/(\d+)/.exec(ua)?.[1];
    assert.match(v.page.userAgent, /Windows NT 10\.0/, "a Windows UA");
    assert.equal(v.page.webgl?.unmaskedRenderer?.replace(/, or similar$/, ""), pick.gpu, `the preset's GPU: ${JSON.stringify({ pick, page: v.page.webgl?.unmaskedRenderer })}`);
    assert.equal(
      p.fingerprint.userAgent,
      v.page.userAgent,
      `the profile shows "${p.fingerprint.userAgent}" (Firefox ${major(p.fingerprint.userAgent)}) for the preset, the page gets "${v.page.userAgent}"`,
    );
  });
});

describe("fingerprint-options: the check before opening (item 38)", () => {
  it("a time zone that does not exist is an error, and the profile does not open", { timeout: 120_000 }, async () => {
    const p = await create({ engine: "camoucat", os: "linux", timezone: { mode: "manual", value: "Mars/Olympus_Mons" } });
    const report = await app.invoke("profile_check", { id: p.id, lookup: false });
    const codes = report.issues.map((i) => `${i.level}:${i.code}`);
    assert.ok(codes.includes("error:bad_timezone"), JSON.stringify(report));
    await assert.rejects(app.api("POST", `/api/v1/profiles/${p.id}/start`, {}), /bad_timezone|does not fit/);
    assert.equal((await app.profile(p.id)).running, false, "not running");
  });

  it("a sound profile has no error or warning", { timeout: 120_000 }, async () => {
    for (const engine of ENGINES) {
      const p = await create({ engine, os: "linux" });
      const report = await app.invoke("profile_check", { id: p.id, lookup: false });
      assert.deepEqual(report.issues.filter((i) => i.level !== "info"), [], `${engine}: ${JSON.stringify(report)}`);
    }
  });
});

for (const engine of ENGINES) {
  describe(`fingerprint-options ${engine}: regenerate keeping groups (item 39)`, () => {
    it("kept groups (screen, GPU, fonts, voices) are the same in the page after regenerating", { timeout: 400_000 }, async () => {
      const fonts = ["Segoe UI", "Calibri", "Tahoma", "Consolas", "Bahnschrift", "Arial", "Verdana", "Georgia", "Segoe UI Emoji", "DejaVu Sans", "Liberation Mono", "Noto Sans", "Cambria", "Candara", "Constantia", "Corbel", "Franklin Gothic Medium", "Gabriola", "Ink Free", "Lucida Console", "MS Gothic", "Palatino Linotype", "Segoe Print", "Segoe Script", "Sylfaen", "Trebuchet MS", "Yu Gothic", "Leelawadee UI", "Nirmala UI", "Javanese Text"];
      const p = await create({ engine, os: "windows", fingerprintOptions: { keep: ["screen", "gpu", "fonts", "voices"] } });
      const rec1 = record(app, p.id);
      const v1 = await visit(p.id, { tag: `${engine}-keep-1`, fonts });
      const r = await app.invoke("profiles_regenerate", { ids: [p.id], os: null });
      const p2 = await app.profile(p.id);
      const rec2 = record(app, p.id);
      const v2 = await visit(p.id, { tag: `${engine}-keep-2`, fonts });
      assert.notDeepEqual(rec2, rec1, `the record changed (${JSON.stringify(r)})`);
      const pick = (rec) => ({ screen: rec.screen, gpu: rec.gpu ?? null, webgl: rec.webgl ?? null, fonts: rec.fonts ?? rec.allFonts ?? null, voices: rec.voices ?? null });
      assert.deepEqual(pick(rec2), pick(rec1), "fingerprint.json keeps the groups");
      assert.equal(p2.fingerprint.gpu.renderer, p.fingerprint.gpu.renderer, "the shown GPU is kept");
      const seen = (v) => ({ gpu: v.page.webgl?.unmaskedRenderer, fonts: v.page.fonts, voices: (v.page.voices ?? []).map((x) => x.name), screen: `${v.page.screen.width}x${v.page.screen.height}` });
      assert.deepEqual(seen(v2), seen(v1), `BUG: kept groups changed in the page after regenerating: before ${JSON.stringify(seen(v1))} after ${JSON.stringify(seen(v2))}`);
    });
  });
}
