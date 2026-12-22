// Real downloads (PLAN B, item 14), in a sandbox without the seed's browsers:
// "Download the latest" on the Browsers page fetches the newest Camouwolf from
// GitHub, checks it against the release's SHA-256, unpacks it, and a profile
// opens with it; the newest Camoucat download is started the same way and
// cancelled after 50 MB.
//
// About 1.4 GB from GitHub. The release list comes from the recording in
// browsers-net.mjs; with BROWSERS_ASSET_CACHE set, archives fetched once are
// served from that folder on later runs.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { waitUntil, webServer } from "./harness.mjs";
import { fakeNet, RELEASE_API } from "./browsers-net.mjs";
import { browserPids, cardText, clickInCard, EventLog, MB, openPage, procExe, recordToasts, waitToast, startAppRetry } from "./browsers-util.mjs";

let net;
let web;
let app;
let ev;
let wolf; // the Camouwolf build offered as the latest

const ENGINES = ["camoucat", "camouwolf"];

function leftovers() {
  const out = [];
  for (const engine of ENGINES) {
    const dir = path.join(app.data, "browsers", engine);
    for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (n.startsWith(".staging-") || n.includes(".old-")) out.push(`${engine}/${n}`);
  }
  const tmp = path.join(app.data, "tmp");
  for (const n of fs.existsSync(tmp) ? fs.readdirSync(tmp) : []) if (n.startsWith("install-")) out.push(`tmp/${n}`);
  return out;
}

function phasesOf(jobId) {
  const seen = [];
  for (const p of ev.payloads((x) => x?.type === "browser-job" && x.jobId === jobId)) if (seen.at(-1) !== p.phase) seen.push(p.phase);
  return seen;
}

/** When an event matching `pred` was first seen (ms since epoch), or null. */
const firstAt = (pred) => ev.all.find((e) => pred(e.payload))?.at ?? null;

before(async () => {
  net = await fakeNet();
  web = await webServer();
  app = await startAppRetry({ name: "browsers-download", seed: false, env: net.env, settings: { language: "en" } });
  ev = await new EventLog(app).start();
  await recordToasts(app);
});

after(async () => {
  await app?.stop();
  await net?.close();
  await web?.close();
});

describe("no browser installed yet", { timeout: 120_000 }, () => {
  it("the Browsers page says so, and a launch says what to do", async () => {
    assert.deepEqual(await app.engine("browsers.installed"), []);
    await openPage(app, "Browsers");
    for (const title of ["Camoucat", "Camouwolf"]) {
      await waitUntil(async () => ((await cardText(app, title)) ?? "").includes(`${title} is not installed.`), `"${title} is not installed." on its card`, 20_000);
    }
    const p = await app.createProfile({ name: "Before any download", engine: "camouwolf" });
    await assert.rejects(app.api("POST", `/api/v1/profiles/${p.id}/start`, {}), /no camouwolf build is installed; install one on the Browsers page/);
  });
});

describe("Camoucat: the newest build, started and cancelled", { timeout: 900_000 }, () => {
  it("downloads the newest stable build with progress, and Cancel stops it and leaves nothing", async () => {
    const list = await app.engine("browsers.available", { engine: "camoucat" });
    const newest = list.versions.find((v) => !v.prerelease);
    const from = await ev.mark();
    const t0 = Date.now();
    assert.ok(await clickInCard(app, "Camoucat", "Download the latest"), "the card's 'Download the latest' button");
    const first = await ev.waitFor((p) => p?.type === "browser-job" && p.engine === "camoucat", "the Camoucat job to start", 30_000, from);
    const jobId = first.payload.jobId;
    let secs;
    try {
      assert.equal(first.payload.versionId, newest.id, "the newest stable build");
      await ev.waitFor((p) => p?.jobId === jobId && p.downloaded >= 50 * MB, "50 MB downloaded", 600_000, from);
      secs = (Date.now() - t0) / 1000;
      const jobs = await app.engine("browsers.jobs");
      const job = jobs.find((j) => j.jobId === jobId);
      assert.deepEqual([job?.versionId, job?.phase], [newest.id, "download"], JSON.stringify(jobs));
      const last = ev.payloads((p) => p?.jobId === jobId && p.phase === "download" && p.total).at(-1);
      assert.equal(last?.total, newest.size, "progress counts toward the size GitHub lists");
      await waitUntil(async () => /Downloading/.test((await cardText(app, "Camoucat")) ?? ""), "the progress row on the card", 10_000);
      assert.ok(await clickInCard(app, "Camoucat", "Cancel"), "the job row's Cancel button");
    } finally {
      // Whatever failed above, do not let 1.3 GB download on.
      await app.engine("browsers.cancel", { jobId }).catch(() => {});
    }
    const end = await ev.waitFor((p) => p?.jobId === jobId && ["done", "error", "cancelled"].includes(p.phase), "the job to end", 30_000, from);
    assert.equal(end.payload.phase, "cancelled", JSON.stringify(end.payload));
    await waitUntil(async () => (await app.engine("browsers.jobs")).length === 0, "the jobs list to empty", 10_000);
    assert.deepEqual(await app.engine("browsers.installed", { engine: "camoucat" }), []);
    assert.deepEqual(leftovers(), []);
    await waitUntil(async () => ((await cardText(app, "Camoucat")) ?? "").includes("Camoucat is not installed."), "the card back to 'not installed'", 10_000);
    const got = ev.payloads((p) => p?.jobId === jobId && p.phase === "download").at(-1).downloaded;
    console.log(`Camoucat ${newest.id}: ${(got / MB).toFixed(0)} of ${(newest.size / MB).toFixed(1)} MB in ${secs.toFixed(1)} s, then cancelled`);
  });
});

describe("Camouwolf: the newest build downloaded, checked and launched", { timeout: 2_400_000 }, () => {
  it("downloads it with progress, checks the SHA-256, unpacks it and lists it", async () => {
    const releases = await net.recorded(RELEASE_API.camouwolf);
    wolf = (await app.engine("browsers.available", { engine: "camouwolf" })).versions.find((v) => !v.prerelease);
    const asset = releases.flatMap((r) => r.assets).find((a) => a.browser_download_url === wolf.url);
    assert.equal(`sha256:${wolf.sha256}`, asset.digest, "the SHA-256 GitHub publishes");
    const from = await ev.mark();
    const t0 = Date.now();
    assert.ok(await clickInCard(app, "Camouwolf", "Download the latest"), "the card's 'Download the latest' button");
    const first = await ev.waitFor((p) => p?.type === "browser-job" && p.engine === "camouwolf", "the Camouwolf job to start", 30_000, from);
    const jobId = first.payload.jobId;
    assert.equal(first.payload.versionId, wolf.id);
    const end = await ev.waitFor((p) => p?.jobId === jobId && ["done", "error", "cancelled"].includes(p.phase), "the download to finish", 2_000_000, from);
    assert.equal(end.payload.phase, "done", JSON.stringify(end.payload));
    assert.deepEqual(phasesOf(jobId), ["download", "verify", "extract", "done"]);
    const verifyAt = firstAt((p) => p?.jobId === jobId && p.phase === "verify");
    const extractAt = firstAt((p) => p?.jobId === jobId && p.phase === "extract");
    const progress = ev.payloads((p) => p?.jobId === jobId && p.phase === "download" && p.downloaded > 0);
    assert.ok(progress.length >= 5, "progress along the way");
    assert.equal(progress.at(-1).downloaded, wolf.size, "every byte");
    const [b] = await app.engine("browsers.installed", { engine: "camouwolf" });
    assert.equal(b?.id, wolf.id);
    assert.equal(b.verified, true, "verified against the SHA-256");
    assert.equal(b.sha256, wolf.sha256);
    assert.equal(b.healthy, true);
    assert.equal(fs.statSync(b.executable).mode & 0o111, 0o111, "the browser binary is executable");
    assert.deepEqual(leftovers(), []);
    assert.equal(fs.readdirSync(path.join(app.data, "tmp")).filter((n) => n.startsWith("install-")).length, 0, "the archive is deleted");
    await waitToast(app, new RegExp(`Camouwolf ${wolf.id.replaceAll(".", "\\.")} installed\\.`), "the installed toast");
    const v = await app.engine("browsers.verify", { engine: "camouwolf", id: wolf.id });
    assert.equal(v.ok, true, JSON.stringify(v));
    const dl = (verifyAt - t0) / 1000;
    const unpack = (end.at - extractAt) / 1000;
    console.log(
      `Camouwolf ${wolf.id}: ${(wolf.size / MB).toFixed(1)} MB archive downloaded in ${dl.toFixed(1)} s (${(wolf.size / MB / dl).toFixed(1)} MB/s), ` +
        `checked in ${((extractAt - verifyAt) / 1000).toFixed(1)} s, unpacked to ${(b.size / MB).toFixed(0)} MB (${v.checked} files) in ${unpack.toFixed(1)} s; ` +
        `${((end.at - t0) / 1000).toFixed(0)} s in all`,
    );
  });

  it("a profile opens with the downloaded build", async () => {
    const p = await app.createProfile({ name: "Fresh Camouwolf", engine: "camouwolf" });
    const { browser, page } = await app.launch(p.id);
    try {
      const dir = path.join(app.data, "browsers", "camouwolf", wolf.id);
      const pids = browserPids(app, dir);
      assert.ok(pids.length > 0, `browser processes from ${dir}`);
      assert.ok(pids.every((pid) => procExe(pid).startsWith(dir)));
      assert.ok(browser.version().startsWith(wolf.version.split(".")[0]), `browser.version() ${browser.version()} is Chromium ${wolf.version}`);
      await page.goto(`${web.url}/fresh`);
      assert.equal(await page.evaluate(() => document.readyState), "complete");
      const ua = await page.evaluate(() => navigator.userAgent);
      console.log(`Camouwolf ${wolf.id}: browser.version() ${browser.version()}, userAgent ${ua}`);
    } finally {
      await browser.close().catch(() => {});
    }
    await app.stopProfile(p.id);
    const opened = (await app.invoke("profiles_history", { id: p.id })).find((h) => h.kind === "opened");
    assert.equal(opened?.detail?.build, wolf.id);
  });

  it("does not download it a second time", async () => {
    await assert.rejects(app.engine("browsers.install", { engine: "camouwolf" }), new RegExp(`${wolf.id.replaceAll(".", "\\.")} is already installed`));
    await openPage(app, "Settings");
    await openPage(app, "Browsers");
    await waitUntil(async () => ((await cardText(app, "Camouwolf")) ?? "").includes(wolf.id), "the build on the Camouwolf card", 15_000);
    assert.equal(await clickInCard(app, "Camouwolf", "Download the latest"), false, "no 'Download the latest' once a build is there");
  });
});
