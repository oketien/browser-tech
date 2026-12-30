// M3: Camoucat's added fonts, only-these-fonts, and its display colour
// profile (ICC), in the real browser.
// - added fonts (shipped for the identity's OS, not drawn for it) reach the
//   page beside the drawn ones; this computer's own fonts never do
// - only these fonts: the page finds those alone
// - a profile kept without its font list gets one at its first launch, with
//   the added fonts on it
// - the ICC file picked reaches Firefox's display profile pref, byte for byte

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { startApp, webServer } from "./harness.mjs";
import { hostFonts, launchConfig, probe, probeRoutes, record, startAppRetry } from "./fingerprint-helpers.mjs";

const require = createRequire(import.meta.url);
let app;
let web;
// Windows fonts Camoucat ships, and Linux fonts installed here.
const SHIPPED = require("../../engine/node_modules/camoucore/dist/camoucat/src/data-files/fonts.json").win;
const HOST_ONLY = ["Ubuntu", "Cantarell", "JetBrains Mono NL"].filter((f) => hostFonts().includes(f) && !SHIPPED.includes(f));
const ICC = "/usr/share/color/icc/colord/AdobeRGB1998.icc";

async function visit(id, tag, fonts) {
  const s = await app.launch(id);
  try {
    const config = launchConfig(app, id);
    const page = await probe(s.page, web.url, { tag, fonts, voicesWaitMs: 0 });
    return { config, fonts: page.fonts };
  } finally {
    await s.browser.close().catch(() => {});
    await app.stopProfile(id);
  }
}

before(async () => {
  web = await webServer({ ...probeRoutes() });
  app = await startAppRetry(startApp, { name: "fonts-icc" });
});

after(async () => {
  await app?.stop();
  await web?.close();
});

describe("fonts camoucat", () => {
  const c = {};
  it("opens a Windows profile as drawn, with fonts added, and with only some", { timeout: 400_000 }, async () => {
    const mk = (fo) => app.createProfile({ engine: "camoucat", os: "windows", fingerprintOptions: fo });
    const plain = await mk({});
    c.plain = await visit(plain.id, "plain", []);
    const drawn = c.plain.config?.config?.fonts ?? [];
    assert.ok(drawn.length > 20, `a drawn list: ${drawn.length}`);
    // Shipped, not drawn: what adding a font is for.
    c.extra = SHIPPED.filter((f) => !drawn.includes(f) && /^[A-Za-z ]+$/.test(f)).slice(0, 4);
    assert.ok(c.extra.length >= 2, "fonts shipped but not drawn");
    c.drawnSome = ["Segoe UI", "Arial", "Calibri"].filter((f) => drawn.includes(f));
    const probeFonts = [...c.extra, ...HOST_ONLY, ...c.drawnSome];
    c.plain = await visit(plain.id, "plain2", probeFonts);
    const added = await mk({ fonts: [...c.extra, ...HOST_ONLY] });
    // Each profile draws its own list: the added one's, as kept.
    c.addedOwn = record(app, added.id)["$identity"]?.config?.fonts ?? [];
    const only = await mk({ fonts: c.extra.slice(0, 2), customFontsOnly: true });
    c.added = await visit(added.id, "added", probeFonts);
    c.only = await visit(only.id, "only", probeFonts);
    console.log(JSON.stringify({ extra: c.extra, host: HOST_ONLY, plain: c.plain.fonts, added: c.added.fonts, only: c.only.fonts }));
  });

  it("the drawn identity lacks the fonts added later", () => {
    assert.ok(c.plain, "opened");
    assert.deepEqual(c.extra.filter((f) => c.plain.fonts[f]), [], JSON.stringify(c.plain.fonts));
  });

  it("added fonts reach the page beside the drawn ones; this computer's never do", () => {
    assert.deepEqual(c.extra.filter((f) => !c.added.fonts[f]), [], JSON.stringify(c.added.fonts));
    assert.deepEqual(c.drawnSome.filter((f) => !c.added.fonts[f]), [], "the drawn fonts stay");
    assert.deepEqual(HOST_ONLY.filter((f) => c.added.fonts[f]), [], "no font of this computer");
    const list = c.added.config?.config?.fonts ?? [];
    assert.ok(c.addedOwn.length > 20, `the profile's own list: ${c.addedOwn.length}`);
    assert.deepEqual(c.addedOwn.filter((f) => !list.includes(f)), [], "the profile's own list is kept");
    assert.deepEqual(c.extra.filter((f) => !list.includes(f)), [], "the added fonts are on it");
  });

  it("only these fonts: the page finds those alone", () => {
    assert.deepEqual(c.only.config?.config?.fonts, c.extra.slice(0, 2));
    // With two fonts left, the generic families fall back to one of them, so
    // the width test (a font against the generic ones) can tell only the other.
    assert.ok(c.extra.slice(0, 2).some((f) => c.only.fonts[f]), JSON.stringify(c.only.fonts));
    for (const f of [...c.extra.slice(2), ...c.drawnSome]) assert.equal(c.only.fonts[f], false, f);
    assert.notEqual(c.only.config?.prefs?.["gfx.bundled-fonts.activate"], 0, "the bundled fonts stay on");
  });

  it("a profile kept without its font list (0.1.0's first builds) gets one, with the added fonts, at its first launch", { timeout: 200_000 }, async () => {
    assert.ok(c.extra, "opened");
    const p = await app.createProfile({ engine: "camoucat", os: "windows", fingerprintOptions: { fonts: c.extra } });
    const file = path.join(app.data, "profiles", p.id, "fingerprint.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(raw["$identity"]?.config, "an identity is kept");
    const screen = raw["$identity"].config["screen.width"];
    delete raw["$identity"].config.fonts;
    fs.writeFileSync(file, JSON.stringify(raw));
    const common = ["Segoe UI", "Arial", "Calibri"];
    const v = await visit(p.id, "old", [...c.extra, ...common]);
    assert.deepEqual(c.extra.filter((f) => !v.fonts[f]), [], JSON.stringify(v.fonts));
    const kept = JSON.parse(fs.readFileSync(file, "utf8"))["$identity"].config;
    assert.ok(Array.isArray(kept.fonts) && kept.fonts.length > 20, "the drawn list is kept now");
    const drawn = common.filter((f) => kept.fonts.includes(f));
    assert.ok(drawn.length, "a common font drawn");
    assert.deepEqual(drawn.filter((f) => !v.fonts[f]), [], "drawn fonts too, not the added ones alone");
    assert.equal(kept["screen.width"], screen, "the rest of the identity stays");
  });

  it("a Camouwolf profile's fonts are not used", { timeout: 200_000 }, async () => {
    const p = await app.createProfile({ engine: "camouwolf", os: "windows", fingerprintOptions: { fonts: ["Arial"], customFontsOnly: true } });
    const v = await visit(p.id, "wolf", ["Segoe UI"]);
    assert.equal(v.fonts["Segoe UI"], true, "drawn as usual");
  });
});

describe("display colour profile (Camoucat)", () => {
  it("the ICC file picked is the one Firefox converts images to", { timeout: 200_000 }, async () => {
    const bytes = fs.readFileSync(ICC);
    const p = await app.createProfile({
      engine: "camoucat",
      os: "windows",
      fingerprintOptions: { displayProfile: { name: "AdobeRGB1998.icc", data: bytes.toString("base64") } },
    });
    const plain = await app.createProfile({ engine: "camoucat", os: "windows" });
    const s = await app.launch(p.id);
    let pref;
    let ok;
    try {
      pref = launchConfig(app, p.id)?.prefs?.["gfx.color_management.display_profile"];
      await s.page.goto(`${web.url}/probe?tag=icc`);
      ok = await s.page.evaluate(() => document.readyState);
    } finally {
      await s.browser.close().catch(() => {});
      await app.stopProfile(p.id);
    }
    assert.equal(typeof pref, "string", "the pref is set");
    assert.ok(fs.readFileSync(pref).equals(bytes), `${pref} holds the picked file`);
    assert.equal(ok, "complete");
    const s2 = await app.launch(plain.id);
    try {
      assert.equal(launchConfig(app, plain.id)?.prefs?.["gfx.color_management.display_profile"], undefined, "none without one");
    } finally {
      await s2.browser.close().catch(() => {});
      await app.stopProfile(plain.id);
    }
  });

  it("a Camouwolf profile ignores one", { timeout: 200_000 }, async () => {
    const p = await app.createProfile({
      engine: "camouwolf",
      os: "windows",
      fingerprintOptions: { displayProfile: { name: "x.icc", data: fs.readFileSync(ICC).toString("base64") } },
    });
    const s = await app.launch(p.id);
    try {
      assert.equal(await s.page.evaluate(() => 1 + 1), 2);
    } finally {
      await s.browser.close().catch(() => {});
      await app.stopProfile(p.id);
    }
  });
});
