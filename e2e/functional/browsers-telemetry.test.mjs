// camoucore telemetry (PLAN B, item 18): off by default, through
// CAMOUCAT_TELEMETRY=0 / CAMOUWOLF_TELEMETRY=0 on the engine and so on every
// browser it starts, and the Settings switch turns it back on.
//
// camoucore reads <PRODUCT>_TELEMETRY_URL for its endpoint: it points at a
// local server here, so a report never leaves the machine and the test sees
// whether one is sent. A page answering like a Cloudflare challenge (cf-ray,
// cf-mitigated: challenge) gives the reporter something to count. camoucore
// 0.8.3 has a reporter for Camouwolf only: a Camoucat launch never reports,
// whatever the setting, so for Camoucat only the switch is checked.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { waitUntil, webServer } from "./harness.mjs";
import { browserPids, enginePid, openPage, pageText, procEnv, startAppRetry } from "./browsers-util.mjs";

let app;
let web;
const reports = [];
const SWITCHES = ["CAMOUCAT_TELEMETRY", "CAMOUWOLF_TELEMETRY", "CAMOUFOX_TELEMETRY"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  web = await webServer({
    "/cf": (_req, res) => {
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "cf-ray": "8f00aa11bb22cc33-SIN", "cf-mitigated": "challenge", server: "cloudflare" });
      res.end("<!doctype html><title>Edge page</title><p>served as by Cloudflare</p>");
    },
    "/telemetry": (req, res, body) => {
      reports.push({ at: Date.now(), body });
      res.writeHead(204);
      res.end();
    },
  });
  const endpoint = `${web.url}/telemetry`;
  app = await startAppRetry({
    name: "browsers-telemetry",
    settings: { language: "en" },
    env: { CAMOUCAT_TELEMETRY_URL: endpoint, CAMOUWOLF_TELEMETRY_URL: endpoint, CAMOUFOX_TELEMETRY_URL: endpoint },
  });
});

after(async () => {
  await app?.stop();
  await web?.close();
});

/** Open a profile, load the edge page, check its browsers' environment, close it. */
async function visitAndClose(profile) {
  const { browser, page } = await app.launch(profile.id);
  let env;
  try {
    await page.goto(`${web.url}/cf`);
    assert.equal(await page.title(), "Edge page");
    const pids = browserPids(app);
    assert.ok(pids.length > 0, "the browser's processes");
    // Chromium rewrites its own environment block (its process titles), so
    // /proc shows it empty: its crashpad handlers inherit it at start and
    // show what the browser was given. Camoucat's main process shows its own.
    const readable = [...pids]
      .sort((a, b) => a - b)
      .map((pid) => procEnv(pid))
      .filter((e) => Object.keys(e).length > 5);
    assert.ok(readable.length > 0, "a browser process with a readable environment");
    env = readable[0];
  } finally {
    await browser.close().catch(() => {});
  }
  await app.stopProfile(profile.id);
  return env;
}

describe("telemetry off by default", { timeout: 600_000 }, () => {
  it("the engine runs with the telemetry switches and says telemetry is off", async () => {
    assert.equal((await app.invoke("get_settings")).telemetryEnabled, false);
    const env = procEnv(await enginePid(app));
    for (const k of SWITCHES) assert.equal(env[k], "0", `engine environment ${k}`);
    assert.equal((await app.engine("engine.info")).telemetry, false);
    await openPage(app, "Browsers");
    await waitUntil(async () => /telemetry off/.test(await pageText(app)), '"telemetry off" on the Browsers page', 30_000);
  });

  for (const engine of ["camoucat", "camouwolf"]) {
    it(`a ${engine} browser runs with its switch and nothing is reported`, async () => {
      const p = await app.createProfile({ name: `Telemetry off ${engine}`, engine });
      const before = reports.length;
      const env = await visitAndClose(p);
      const key = `${engine.toUpperCase()}_TELEMETRY`;
      assert.equal(env[key], "0", `browser environment ${key}`);
      await sleep(5000);
      assert.deepEqual(reports.slice(before), [], "no telemetry report");
    });
  }
});

describe("telemetry turned on in Settings", { timeout: 900_000 }, () => {
  it("restarts the engine without the switches", async () => {
    const oldPid = await enginePid(app);
    await app.invoke("update_settings", { patch: { telemetryEnabled: true } });
    await waitUntil(async () => {
      const pid = await enginePid(app);
      return pid && pid !== oldPid;
    }, "the engine to restart", 30_000);
    const env = procEnv(await enginePid(app));
    for (const k of SWITCHES) assert.equal(env[k], undefined, `engine environment has no ${k}`);
    // A cold engine start can pass the 30 s an engine.info call is given here (slow shared disk).
    let info = null;
    await waitUntil(
      async () => {
        info = await app.engine("engine.info").catch(() => null);
        return info !== null;
      },
      "the new engine to answer",
      120_000,
      1000,
    );
    assert.equal(info.telemetry, true);
  });

  it("a camoucat browser runs without the switch", async () => {
    const p = await app.createProfile({ name: "Telemetry on camoucat", engine: "camoucat" });
    const env = await visitAndClose(p);
    for (const k of SWITCHES) assert.equal(env[k], undefined, `browser environment has no ${k}`);
  });

  it("a camouwolf launch reports the challenge it met, and nothing that identifies the user", async () => {
    const p = await app.createProfile({ name: "Telemetry on camouwolf", engine: "camouwolf" });
    const before = reports.length;
    const env = await visitAndClose(p);
    for (const k of SWITCHES) assert.equal(env[k], undefined, `browser environment has no ${k}`);
    await waitUntil(() => reports.length > before, "a telemetry report after the browser closed", 30_000);
    const sent = JSON.parse(reports.at(-1).body);
    assert.equal(sent.product, "camouwolf", JSON.stringify(sent));
    assert.equal(sent.counts?.cloudflare?.challenge, 1, `the Cloudflare challenge is counted: ${JSON.stringify(sent)}`);
    assert.ok(["none", "self-hosted"].includes(sent.proxy_provider), `no proxy, or the app's local relay: ${sent.proxy_provider}`);
    const text = JSON.stringify(sent);
    for (const bad of ["127.0.0.1", "/cf", p.id, p.name]) assert.equal(text.includes(bad), false, `no ${bad} in the report`);
    console.log(`telemetry report: ${text}`);
  });

  it("switching it off again while a profile is open does not close that profile", async () => {
    const p = await app.createProfile({ name: "Open while telemetry changes", engine: "camoucat" });
    const { browser, page } = await app.launch(p.id);
    try {
      await page.goto(`${web.url}/before`);
      const oldPid = await enginePid(app);
      await app.invoke("update_settings", { patch: { telemetryEnabled: false } });
      await sleep(10_000);
      const running = (await app.profile(p.id)).running;
      const pid = await enginePid(app);
      assert.ok(
        running && browser.isConnected(),
        `changing the telemetry setting closed the open profile (engine ${oldPid} -> ${pid}, profile running: ${running}, browser connected: ${browser.isConnected()})`,
      );
      await page.goto(`${web.url}/after`);
    } finally {
      await browser.close().catch(() => {});
      await app.stopProfile(p.id).catch(() => {});
    }
    // Once nothing is open the new setting must be in force.
    await waitUntil(async () => procEnv(await enginePid(app)).CAMOUCAT_TELEMETRY === "0", "the engine to run with the switches again", 60_000);
  });
});
