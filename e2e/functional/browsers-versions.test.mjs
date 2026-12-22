// Several builds side by side (PLAN B, items 15 and 16), in a sandbox with the
// seed's Camoucat 159.0-beta.48: an older Camoucat (158.0.1-beta.41, 1.2 GB)
// is downloaded from the version list next to it; profiles pinned to either
// build open that build, both at once; the default build; a damaged build,
// what a launch says about it, and Repair; removing a build that profiles use
// or run, and the last build of an engine.
//
// The release list comes from the recording in browsers-net.mjs. Run it with
// BROWSERS_ASSET_CACHE set: Repair downloads the build again, and the cache
// serves that copy from disk instead of a second 1.2 GB from GitHub.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { root, waitUntil, webServer } from "./harness.mjs";
import { fakeNet, RELEASE_API } from "./browsers-net.mjs";
import {
  browserPids,
  cardText,
  clickInCard,
  clickInDialog,
  dialogText,
  EventLog,
  MB,
  openPage,
  procExe,
  recordToasts,
  startAppRetry,
  toasts,
  waitToast,
} from "./browsers-util.mjs";

const NEW = "159.0-beta.48"; // from the seed
const OLD = "158.0.1-beta.41"; // downloaded here

let net;
let web;
let app;
let ev;
let pNew;
let pOld;
let pAny;

const dirOf = (id) => path.join(app.data, "browsers", "camoucat", id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Open a profile and report which build runs it; the caller closes it. */
async function open(profile) {
  let s;
  try {
    s = await app.launch(profile.id);
  } catch (e) {
    const log = app
      .logs(6000)
      .split("\n")
      .filter((l) => /WARN|ERROR|engine|launch/i.test(l))
      .slice(-12)
      .join("\n");
    e.message += `\n--- app log ---\n${log}`;
    throw e;
  }
  const pids = browserPids(app).filter((pid) => (procExe(pid) ?? "").includes("/camoucat/"));
  const builds = [...new Set(pids.map((pid) => path.relative(path.join(app.data, "browsers", "camoucat"), procExe(pid)).split(path.sep)[0]))];
  return { ...s, builds };
}

async function close(profile, s) {
  await s?.browser.close().catch(() => {});
  await app.stopProfile(profile.id).catch(() => {});
}

async function lastOpened(profile) {
  // The history lists the newest entry first.
  return (await app.invoke("profiles_history", { id: profile.id })).find((h) => h.kind === "opened")?.detail ?? null;
}

async function installedIds() {
  return (await app.engine("browsers.installed", { engine: "camoucat" })).map((b) => b.id);
}

before(async () => {
  net = await fakeNet();
  web = await webServer();
  app = await startAppRetry({ name: "browsers-versions", env: net.env, settings: { language: "en" } });
  ev = await new EventLog(app).start();
  await recordToasts(app);
  assert.deepEqual(await installedIds(), [NEW], "the seed's Camoucat");
});

after(async () => {
  await app?.stop();
  await net?.close();
  await web?.close();
});

describe("an older build next to the newest (item 15)", { timeout: 2_400_000 }, () => {
  it("downloads it from the version list", async () => {
    const releases = await net.recorded(RELEASE_API.camoucat);
    const offered = (await app.engine("browsers.available", { engine: "camoucat" })).versions.find((v) => v.id === OLD);
    assert.ok(offered && !offered.prerelease, `${OLD} is offered as a stable build`);
    // Builds before 159.0-beta.45 were published under the camoufox name.
    const asset = releases.flatMap((r) => r.assets).find((a) => a.browser_download_url === offered.url);
    assert.ok(asset?.digest, `the release of ${OLD} has a digest`);
    await openPage(app, "Browsers");
    await waitUntil(() => clickInCard(app, "Camoucat", "Download"), "the Camoucat card's Download button", 30_000);
    await waitUntil(async () => ((await dialogText(app)) ?? "").includes(OLD), `${OLD} in the version list`, 30_000);
    const clicked = await app.session.run(
      `const d = [...document.querySelectorAll('[role="dialog"]')].at(-1);
       const li = [...d.querySelectorAll("li")].find((x) => x.querySelector("span.font-medium")?.textContent.trim() === arguments[0]);
       const b = li && [...li.querySelectorAll("button")].find((x) => x.innerText.trim() === "Download");
       if (!b) return false;
       b.click();
       return true;`,
      OLD,
    );
    assert.ok(clicked, `the Download button of ${OLD}`);
    const marked = await app.session.run(
      `const d = [...document.querySelectorAll('[role="dialog"]')].at(-1);
       const li = [...d.querySelectorAll("li")].find((x) => x.querySelector("span.font-medium")?.textContent.trim() === arguments[0]);
       return li ? li.innerText : null;`,
      NEW,
    );
    assert.match(marked ?? "", /Installed/, `the installed build is marked in the list: ${marked}`);
    const from = await ev.mark();
    const t0 = Date.now();
    const first = await ev.waitFor((p) => p?.type === "browser-job" && p.versionId === OLD, "the job to start", 30_000, from);
    await clickInDialog(app, "Close");
    const end = await ev.waitFor((p) => p?.jobId === first.payload.jobId && ["done", "error", "cancelled"].includes(p.phase), "the download to finish", 2_000_000, from);
    assert.equal(end.payload.phase, "done", JSON.stringify(end.payload));
    const b = (await app.engine("browsers.installed", { engine: "camoucat" })).find((x) => x.id === OLD);
    assert.equal(b?.verified, true);
    assert.equal(`sha256:${b.sha256}`, asset.digest);
    assert.deepEqual(await installedIds(), [NEW, OLD], "both, newest first");
    await waitToast(app, new RegExp(`Camoucat ${OLD.replaceAll(".", "\\.")} installed\\.`), "the installed toast");
    console.log(`Camoucat ${OLD}: ${(asset.size / MB).toFixed(1)} MB archive, unpacked to ${(b.size / MB).toFixed(0)} MB, in ${((end.at - t0) / 1000).toFixed(0)} s`);
  });

  it("profiles pinned to each build open that build, side by side", async () => {
    pNew = await app.createProfile({ name: "On the newest", engine: "camoucat", browserVersion: NEW });
    pOld = await app.createProfile({ name: "On the older", engine: "camoucat", browserVersion: OLD });
    pAny = await app.createProfile({ name: "On the default", engine: "camoucat" });
    const a = await open(pNew);
    let b;
    try {
      b = await open(pOld);
      const pidsNew = browserPids(app, dirOf(NEW));
      const pidsOld = browserPids(app, dirOf(OLD));
      assert.ok(pidsNew.length > 0 && pidsOld.length > 0, `both builds run at once (${pidsNew.length} + ${pidsOld.length} processes)`);
      assert.match(a.browser.version(), /^159\.0/, `browser.version() of the newest: ${a.browser.version()}`);
      assert.match(b.browser.version(), /^158\.0\.1/, `browser.version() of the older: ${b.browser.version()}`);
      await a.page.goto(`${web.url}/new`);
      await b.page.goto(`${web.url}/old`);
      const uaNew = await a.page.evaluate(() => navigator.userAgent);
      const uaOld = await b.page.evaluate(() => navigator.userAgent);
      console.log(`${NEW}: version() ${a.browser.version()}, UA ${uaNew}\n${OLD}: version() ${b.browser.version()}, UA ${uaOld}`);
    } finally {
      await close(pOld, b);
      await close(pNew, a);
    }
    assert.equal((await lastOpened(pNew)).build, NEW);
    assert.equal((await lastOpened(pOld)).build, OLD);
  });

  it("a profile without a pin opens the default build, which the star sets", async () => {
    let s = await open(pAny);
    await close(pAny, s);
    assert.deepEqual(s.builds, [NEW], "the newest stable build by default");
    await openPage(app, "Settings");
    await openPage(app, "Browsers");
    await waitUntil(async () => ((await cardText(app, "Camoucat")) ?? "").includes(OLD), "the older build on the card", 15_000);
    // The star applies to every profile without a pinned version (launcher.rs pick_build), and says so.
    assert.ok(await clickInCard(app, "Camoucat", "Use this version for every profile without a pinned version", OLD), "the star of the older build");
    await waitUntil(async () => (await app.invoke("get_settings")).defaultBrowserVersions?.camoucat === OLD, "the default to change", 10_000);
    const pFresh = await app.createProfile({ name: "New after the star", engine: "camoucat" });
    s = await open(pFresh);
    await close(pFresh, s);
    assert.deepEqual(s.builds, [OLD], "a new profile opens the chosen default build");
    s = await open(pNew);
    await close(pNew, s);
    assert.deepEqual(s.builds, [NEW], "a pinned profile keeps its build");
  });

  it("a profile last opened with the newer build also opens with the older default", async () => {
    // pAny ran 159.0 above; the star now sends it to 158.0.1 (Firefox calls this a downgrade).
    const t0 = Date.now();
    let s = null;
    let failure = null;
    const launching = open(pAny).then(
      (r) => {
        s = r;
      },
      (e) => {
        failure = e.message.split("\n")[0].slice(0, 300);
      },
    );
    // Still opening after 30 s: look at the screen the browser is on.
    let screen = "";
    if ((await Promise.race([launching.then(() => "done"), sleep(30_000).then(() => "slow")])) === "slow") {
      const x = { ...process.env, DISPLAY: `:${app.display}` };
      const shot = path.join(root, "test-results", "functional", "browsers-downgrade-hang.png");
      try {
        execFileSync("import", ["-window", "root", shot], { env: x, timeout: 20_000 });
        screen += ` screenshot ${path.relative(root, shot)};`;
      } catch {
        /* no picture */
      }
      try {
        const names = execFileSync("xdotool", ["search", "--onlyvisible", "--name", ".", "getwindowname", "%@"], { env: x, timeout: 10_000, encoding: "utf8" });
        screen += ` windows on screen: ${JSON.stringify(names.trim().split("\n"))};`;
      } catch {
        /* none */
      }
    }
    await launching;
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    const builds = s?.builds;
    await close(pAny, s);
    if (failure) {
      const compat = path.join(app.data, "profiles", pAny.id, "data", "compatibility.ini");
      const last = fs.existsSync(compat) ? /LastVersion=(.*)/.exec(fs.readFileSync(compat, "utf8"))?.[1] : "?";
      const left = browserPids(app, dirOf(OLD)).length;
      assert.fail(
        `"${pAny.name}" (profile last written by ${last}) did not open with the default ${OLD}: after ${secs} s: ${failure}; ` +
          `${left} processes of ${OLD} left running; profile running: ${(await app.profile(pAny.id)).running};${screen}`,
      );
    }
    assert.deepEqual(builds, [OLD]);
  });
});

describe("a damaged build and Repair (item 16)", { timeout: 2_400_000 }, () => {
  let launchError = null;

  it("'Check files' finds the missing file", async () => {
    fs.rmSync(path.join(dirOf(OLD), "libxul.so"));
    const v = await app.engine("browsers.verify", { engine: "camoucat", id: OLD });
    assert.equal(v.ok, false);
    assert.deepEqual(v.missing, ["libxul.so"]);
    const fromToasts = (await toasts(app)).length;
    assert.ok(await clickInCard(app, "Camoucat", "Check files", OLD), "the row's 'Check files' button");
    await waitUntil(async () => (await toasts(app)).slice(fromToasts).some((t) => t.text.includes("Files are missing or changed. Use Repair to download again.")), "the toast", 30_000);
    assert.match(await cardText(app, "Camoucat"), /1 missing, 0 changed/);
    assert.match(await cardText(app, "Camoucat"), /Broken/);
  });

  it("opening a profile on it fails with an error that says what is wrong", async () => {
    try {
      const s = await open(pOld);
      await close(pOld, s);
      assert.fail(`the profile opened (builds ${s.builds.join(", ")}) although ${OLD} lacks libxul.so`);
    } catch (e) {
      if (e.code === "ERR_ASSERTION") throw e;
      launchError = e.message;
    }
    console.log(`launch error with libxul.so missing: ${launchError.slice(0, 1500)}`);
    assert.equal((await app.profile(pOld.id)).running, false, "not left running");
    // The raw browser log names libxul.so; the user needs to hear that the build is damaged and what to do.
    assert.match(
      launchError.split("--- app log ---")[0],
      /damaged|missing files|broken|repair/i,
      `the error does not say the build is damaged or point to Repair: ${launchError.slice(0, 400)}`,
    );
  });

  it("Repair downloads it again and the profile opens", async () => {
    const from = await ev.mark();
    const t0 = Date.now();
    assert.ok(await clickInCard(app, "Camoucat", "Repair (download again)", OLD), "the row's Repair button");
    const first = await ev.waitFor((p) => p?.type === "browser-job" && p.versionId === OLD, "the repair job", 30_000, from);
    const end = await ev.waitFor((p) => p?.jobId === first.payload.jobId && ["done", "error", "cancelled"].includes(p.phase), "the repair to finish", 2_000_000, from);
    assert.equal(end.payload.phase, "done", JSON.stringify(end.payload));
    assert.ok(fs.existsSync(path.join(dirOf(OLD), "libxul.so")));
    assert.equal((await app.engine("browsers.verify", { engine: "camoucat", id: OLD })).ok, true);
    const left = fs.readdirSync(path.dirname(dirOf(OLD))).filter((n) => n.startsWith("."));
    assert.deepEqual(left, [], "no staging or replaced copy left");
    const s = await open(pOld);
    await close(pOld, s);
    assert.deepEqual(s.builds, [OLD]);
    console.log(`Repair of ${OLD}: ${((end.at - t0) / 1000).toFixed(0)} s`);
  });
});

describe("removing builds that profiles use (item 15)", { timeout: 900_000 }, () => {
  it("the Remove dialog names the profiles pinned to the build", async () => {
    await openPage(app, "Settings");
    await openPage(app, "Browsers");
    await waitUntil(async () => ((await cardText(app, "Camoucat")) ?? "").includes(OLD), "the older build on the card", 15_000);
    assert.ok(await clickInCard(app, "Camoucat", "Remove", OLD), "the row's Remove button");
    await waitUntil(async () => ((await dialogText(app)) ?? "").includes(`Remove ${OLD}?`), "the Remove dialog", 10_000);
    assert.match(await dialogText(app), /1 profiles use this build \(On the older\)\. Once it is removed they use the engine's default\./);
    assert.ok(await clickInDialog(app, "Cancel"));
  });

  it("removing a build while a profile runs on it is refused, or at least does not break that browser", async () => {
    const s = await open(pOld);
    try {
      assert.deepEqual(s.builds, [OLD]);
      const fromToasts = (await toasts(app)).length;
      assert.ok(await clickInCard(app, "Camoucat", "Remove", OLD), "the row's Remove button");
      await waitUntil(async () => ((await dialogText(app)) ?? "").includes(`Remove ${OLD}?`), "the Remove dialog", 10_000);
      const warned = await dialogText(app);
      assert.ok(await clickInDialog(app, "Remove"), "the dialog's Remove button");
      await waitUntil(async () => (await toasts(app)).length > fromToasts, "a toast after Remove", 30_000);
      const said = (await toasts(app)).slice(fromToasts).map((t) => t.text);
      if (!fs.existsSync(dirOf(OLD))) {
        // The folder is gone under the running browser: does it still work?
        let still = "still loads pages";
        try {
          await s.page.goto(`${web.url}/after-remove`, { timeout: 20_000 });
          const p2 = await s.context.newPage();
          await p2.goto(`http://localhost:${new URL(web.url).port}/other-site`, { timeout: 20_000 });
          await p2.evaluate(() => document.title);
        } catch (e) {
          still = `fails: ${e.message.split("\n")[0]}`;
        }
        const running = (await app.profile(pOld.id)).running;
        assert.fail(
          `Remove deleted ${OLD} while "${pOld.name}" was running on it (dialog: "${warned.replaceAll("\n", " | ")}", toasts: ${JSON.stringify(said)}); ` +
            `afterwards the browser ${still}, profile running: ${running}`,
        );
      }
      assert.ok(said.some((t) => /running|in use|open/i.test(t)), `refused with a clear reason: ${JSON.stringify(said)}`);
    } finally {
      await close(pOld, s);
    }
  });

  it("removing the default build clears the default", async () => {
    if (fs.existsSync(dirOf(OLD))) {
      await openPage(app, "Settings");
      await openPage(app, "Browsers");
      await waitUntil(async () => ((await cardText(app, "Camoucat")) ?? "").includes(OLD), "the older build on the card", 15_000);
      assert.ok(await clickInCard(app, "Camoucat", "Remove", OLD));
      await waitUntil(async () => ((await dialogText(app)) ?? "").includes(`Remove ${OLD}?`), "the Remove dialog", 10_000);
      assert.ok(await clickInDialog(app, "Remove"));
    }
    await waitToast(app, new RegExp(`Removed ${OLD.replaceAll(".", "\\.")}\\.`), "the Removed toast");
    assert.deepEqual(await installedIds(), [NEW]);
    await sleep(3000);
    const left = (await app.invoke("get_settings")).defaultBrowserVersions;
    assert.equal(left?.camoucat, undefined, `${OLD} is gone, yet the settings still name it the Camoucat default: ${JSON.stringify(left)}`);
  });

  it("a profile pinned to a removed build opens with the newest one", async () => {
    assert.ok(!fs.existsSync(dirOf(OLD)));
    assert.equal((await app.profile(pOld.id)).browserVersion, OLD, "the profile keeps its pin");
    const s = await open(pOld);
    await close(pOld, s);
    assert.deepEqual(s.builds, [NEW]);
    assert.equal((await lastOpened(pOld)).build, NEW);
  });

  it("with no Camoucat build left, opening a Camoucat profile says to install one", async () => {
    assert.deepEqual(await app.engine("browsers.remove", { engine: "camoucat", id: NEW }), { removed: true });
    await assert.rejects(app.api("POST", `/api/v1/profiles/${pNew.id}/start`, {}), /no camoucat build is installed; install one on the Browsers page/);
    assert.equal((await app.profile(pNew.id)).running, false);
    await sleep(500);
  });
});
