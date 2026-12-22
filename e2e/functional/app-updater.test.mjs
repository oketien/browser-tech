// PLAN A item 6: the app's own updates (Tauri updater, feed and key from
// Settings). No feed; a local feed (latest.json) with older and newer
// versions; a feed that fails; and a package that does not match its
// signature, which must be refused before anything is written. A package
// with a good signature is never served: nothing is installed over the
// executable.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { root, waitUntil, webServer } from "./harness.mjs";
import { minisignKey, restartPatient, startAppPatient, vi } from "./app-helpers.mjs";

const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const PACKAGE = "/camou-manager_99.0.0_amd64.AppImage.tar.gz";

let app;
let feed;
/** What /latest.json answers: an object (JSON), a string (raw text) or null (404). */
let manifest = null;
let payload = Buffer.alloc(0);
const key = minisignKey();

function release(v, signature) {
  return {
    version: v,
    notes: `Notes for ${v}`,
    pub_date: "2026-12-20T10:00:00Z",
    platforms: { "linux-x86_64": { url: `${feed.url}${PACKAGE}`, signature } },
  };
}

before(async () => {
  feed = await webServer({
    "/latest.json": (req, res) => {
      if (manifest === null) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        return res.end("not here");
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(typeof manifest === "string" ? manifest : JSON.stringify(manifest));
    },
    [PACKAGE]: (req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": payload.length });
      res.end(payload);
    },
  });
  app = await startAppPatient({ name: "app-updater" });
});

after(async () => {
  await app?.stop();
  await feed?.close();
});

const hits = (p) => feed.requests.filter((r) => r.url.split("?")[0] === p).length;
const check = () => app.invoke("check_update");
const exeStat = () => {
  const s = fs.statSync(app.exe);
  return { ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs };
};

describe("app updates (6)", { timeout: 600_000 }, () => {
  it("says updates are not set up when no feed is configured: the debug build carries no feed or key", async () => {
    const info = await check();
    assert.deepEqual(
      { configured: info.configured, available: info.available, currentVersion: info.currentVersion },
      { configured: false, available: false, currentVersion: version },
    );
    assert.equal(feed.requests.length, 0, "nothing was fetched");
  });

  it("does not use a feed that has no public key", async () => {
    await app.invoke("update_settings", { patch: { updateEndpoint: `${feed.url}/latest.json`, updatePubkey: "" } });
    manifest = release("99.0.0", key.sign(Buffer.from("x")));
    const info = await check();
    assert.equal(info.configured, false, "a feed without its key is not used");
    assert.equal(hits("/latest.json"), 0, "the feed was not even asked");
  });

  it("tells the user what is missing when the feed has no key (the window says no server is set)", { timeout: 60_000 }, async () => {
    // Settings → Updates → "Check now", as a user does, with the feed above
    // and no key: the toast should not claim that no server is set.
    const nav = (await app.session.findAll("nav button", vi.nav.settings))[0];
    assert.ok(nav, "the Settings button in the side bar");
    await nav.click();
    await (await app.session.button(vi.settings.checkNow)).click();
    let toast = "";
    await waitUntil(async () => {
      toast = await app.session.run(`return document.querySelector("[aria-live=polite]")?.innerText ?? "";`);
      return toast.trim() !== "";
    }, "the toast with the result of the check", 15_000);
    assert.ok(
      !toast.includes(vi.settings.updateNotConfigured),
      `with an update server set and no signing key the window says "${vi.settings.updateNotConfigured}" (no update server is set)`,
    );
  });

  it("does not offer a version that is not newer", async () => {
    await app.invoke("update_settings", { patch: { updateEndpoint: `${feed.url}/latest.json`, updatePubkey: key.pubkey } });
    for (const v of ["0.0.1", version]) {
      manifest = release(v, key.sign(Buffer.from("x")));
      const before = hits("/latest.json");
      const info = await check();
      assert.deepEqual([info.configured, info.available, info.version], [true, false, null], `feed version ${v}`);
      assert.equal(hits("/latest.json"), before + 1, "the feed was asked");
    }
  });

  it("offers a newer version with its notes and date", async () => {
    manifest = release("99.0.0", key.sign(Buffer.from("x")));
    const info = await check();
    assert.equal(info.configured, true);
    assert.equal(info.available, true);
    assert.equal(info.version, "99.0.0");
    assert.equal(info.notes, "Notes for 99.0.0");
    assert.ok(info.date && info.date.includes("2026"), `the release date (${info.date})`);
    const ua = feed.requests.filter((r) => r.url.startsWith("/latest.json")).at(-1).headers["user-agent"] ?? "";
    assert.ok(ua.length > 0, "the check says who asks");
  });

  it("refuses a package that does not match its signature, before anything is written", { timeout: 120_000 }, async () => {
    // The signature is of other bytes: verification must fail. (Never a good one.)
    const signed = crypto.randomBytes(4096);
    payload = crypto.randomBytes(4096);
    assert.ok(!payload.equals(signed));
    manifest = release("99.0.0", key.sign(signed));
    assert.equal((await check()).available, true);
    const exeBefore = exeStat();
    const dirBefore = fs.readdirSync(app.work).sort();
    await assert.rejects(app.invoke("install_update"), (e) => {
      assert.match(e.message, /signature|verif/i, `the error names the signature: ${e.message}`);
      return true;
    });
    assert.equal(hits(PACKAGE), 1, "the package was downloaded (so the signature was what refused it)");
    assert.deepEqual(exeStat(), exeBefore, "the executable is untouched");
    assert.deepEqual(fs.readdirSync(app.work).sort(), dirBefore, "nothing new next to the executable");
    assert.ok((await app.invoke("app_info")).version === version, "the app still runs");
    await assert.rejects(app.invoke("install_update"), /check first/, "a second install asks for a new check");
  });

  it("checks the feed at start when asked to, and shows the new version in the title bar", { timeout: 300_000 }, async () => {
    manifest = release("99.0.0", key.sign(Buffer.from("x")));
    await app.invoke("update_settings", { patch: { checkUpdatesOnStart: true } });
    try {
      const before = hits("/latest.json");
      await restartPatient(app);
      await waitUntil(() => hits("/latest.json") > before, "the check at start", 30_000);
      const label = vi.update.available.replace("{{version}}", "99.0.0");
      const button = await app.session.waitFor("button", label, 15_000);
      await button.click();
      await waitUntil(async () => (await app.session.findAll("button", vi.settings.installUpdate)).length > 0, "the update section with Install", 10_000);
    } finally {
      await app.invoke("update_settings", { patch: { checkUpdatesOnStart: false } });
    }
  });

  it("reports a feed that is missing or unreadable as an error", async () => {
    manifest = null;
    await assert.rejects(check(), (e) => e.message.length > 0, "a 404 feed");
    manifest = "{ not json";
    await assert.rejects(check(), (e) => e.message.length > 0, "a feed that is not JSON");
    manifest = { version: "99.0.0", platforms: { "windows-x86_64": { url: `${feed.url}${PACKAGE}`, signature: key.sign(Buffer.from("x")) } } };
    await assert.rejects(check(), (e) => e.message.length > 0, "a feed with no build for this system");
  });
});
