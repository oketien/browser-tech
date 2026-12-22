// The engine under trouble, and the end of a session: the engine restarted
// or killed while browsers run, a setting that restarts it, the launch
// concurrency setting, quitting with browsers open, the app killed with a
// browser open, and what a portable session leaves outside its data folder
// (PLAN A item 5).

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { waitUntil, webServer } from "./harness.mjs";
import {
  dropSession,
  enginePatient,
  kill,
  openFilesOutside,
  openPatient,
  procsOfKind,
  processTree,
  sandboxProcs,
  settleEngine,
  sleep,
  startAppPatient,
  stillAlive,
  waitAppExit,
  walk,
} from "./app-helpers.mjs";

let app;
let web;
const profiles = {};
/** Files outside the sandbox the processes held open with two browsers up. */
let outsideFiles = [];

before(async () => {
  web = await webServer();
  app = await startAppPatient({ name: "app-engine" });
  profiles.cat = await app.createProfile({ name: "Engine cat", engine: "camoucat" });
  profiles.wolf = await app.createProfile({ name: "Engine wolf", engine: "camouwolf" });
  profiles.cat2 = await app.createProfile({ name: "Engine cat 2", engine: "camoucat" });
});

after(async () => {
  await app?.stop();
  await web?.close();
});

const status = () => app.invoke("engine_status");
const enginePids = () => procsOfKind(app, "engine").map((p) => p.pid);
/** The browser processes of one profile (its folder is on their command line). */
const browsersOf = (id) => procsOfKind(app, "browser").filter((p) => p.cmd.includes(path.join("profiles", id)));
const allBrowsers = () => procsOfKind(app, "browser");
const running = async (id) => (await app.profile(id)).running;
const history = async (id) => app.invoke("profiles_history", { id, limit: 50 });
const lastOf = (entries, kinds) => entries.filter((e) => kinds.includes(e.kind)).sort((a, b) => String(a.at).localeCompare(String(b.at))).at(-1);

/** Open a profile and load a page in it. */
async function open(id, page = "/hello") {
  const { browser, page: tab } = await app.launch(id);
  await tab.goto(`${web.url}${page}`, { timeout: 60_000 });
  assert.equal(await tab.title(), "Test page");
  // Disconnect Playwright; the browser stays open in the app.
  await browser.close().catch(() => {});
  await waitUntil(() => browsersOf(id).length > 0, `the browser of ${id}`, 30_000);
}
async function closeAll() {
  for (const p of Object.values(profiles)) if (await running(p.id).catch(() => false)) await app.stopProfile(p.id);
}
async function fail(e, name) {
  await app.screenshot(name).catch(() => {});
  throw new Error(`${e.message}\n${app.logs(4000)}`);
}

describe("the engine and the end of a session", { timeout: 2_400_000 }, () => {
  it("engine_restart starts a fresh engine that keeps running", { timeout: 300_000 }, async () => {
    await settleEngine(app);
    const before = await status();
    assert.ok(enginePids().includes(before.pid), "the status names the running engine");
    const st = await app.invoke("engine_restart");
    assert.equal(st.running, true);
    assert.notEqual(st.pid, before.pid, "a new engine");
    await enginePatient(app, "engine.ping");
    await sleep(4000); // past the old engine's kill timer
    const now = await status();
    assert.deepEqual(enginePids(), [st.pid], "one engine process: the new one");
    assert.deepEqual([now.running, now.pid, now.error ?? null], [true, st.pid, null], JSON.stringify(now));
  });

  it("two restarts in a row: the status still matches the engine, and a setting that needs a restart still gets one", { timeout: 300_000 }, async () => {
    await settleEngine(app);
    await app.invoke("engine_restart");
    // The second stops an engine that is still starting, as a double click
    // on "restart engine" or two setting changes in a row do.
    const second = await app.invoke("engine_restart");
    await enginePatient(app, "engine.ping");
    await sleep(4000);
    const st = await status();
    const live = enginePids();
    assert.deepEqual(live, [second.pid], "one engine runs: the last one");
    // A setting the engine reads at start: the GitHub token.
    await app.invoke("update_settings", { patch: { githubToken: "ghp_000000000000000000000000000000000000" } });
    let restarted = false;
    try {
      await waitUntil(() => {
        const pids = enginePids();
        return pids.length === 1 && pids[0] !== second.pid;
      }, "the engine to restart for the new token", 30_000);
      restarted = true;
    } catch {
      /* reported below */
    }
    try {
      assert.ok(
        st.running && st.pid === second.pid && restarted,
        `after two restarts engine_status says running=${st.running}, pid=${st.pid}, error=${JSON.stringify(st.error)} while engine ${live} runs and answers; ` +
          `then changing the GitHub token ${restarted ? "did" : "did not"} restart the engine (it is skipped while the status says the engine is stopped)`,
      );
    } finally {
      await settleEngine(app);
      await app.invoke("update_settings", { patch: { githubToken: "" } });
      await sleep(1000);
      await settleEngine(app);
    }
  });

  it("changing a setting that restarts the engine leaves open browsers alone", { timeout: 400_000 }, async () => {
    await settleEngine(app);
    try {
      await open(profiles.cat.id, "/before-setting");
      const browsers = browsersOf(profiles.cat.id);
      const tree = browsers.map((b) => ({ pid: b.pid, start: b.start }));
      const enginePid = (await status()).pid;
      await app.invoke("update_settings", { patch: { githubToken: "ghp_111111111111111111111111111111111111" } });
      // Give the app time to act on it either way.
      await waitUntil(async () => !enginePids().includes(enginePid) || !(await running(profiles.cat.id)), "the engine to restart", 20_000).catch(() => {});
      await sleep(5000);
      const alive = stillAlive(tree).length;
      const stillRunning = await running(profiles.cat.id);
      const h = lastOf(await history(profiles.cat.id), ["closed", "crashed"]);
      assert.ok(
        stillRunning && alive === tree.length,
        `after changing the GitHub token in Settings the open profile ${stillRunning ? "is still marked running" : "was closed"}; ${alive} of ${tree.length} browser processes live; history: ${JSON.stringify(h ?? null)}`,
      );
    } catch (e) {
      await fail(e, "engine-setting-restart");
    } finally {
      await closeAll().catch(() => {});
      await settleEngine(app).catch(() => {});
      await app.invoke("update_settings", { patch: { githubToken: "" } });
      await sleep(1000);
      await settleEngine(app).catch(() => {});
    }
  });

  it("notices a killed engine: the profiles close as crashed, no browser is left behind, and the next call starts a new engine", { timeout: 600_000 }, async () => {
    await settleEngine(app);
    try {
      await open(profiles.cat.id, "/before-kill-cat");
      await open(profiles.wolf.id, "/before-kill-wolf");
      const before = await status();
      const tree = processTree(before.pid);
      const browserTree = tree.filter((p) => allBrowsers().some((b) => b.pid === p.pid));
      assert.ok(browserTree.length >= 2, `browser processes under the engine: ${browserTree.length}`);
      kill([before.pid], "SIGKILL");

      await waitUntil(async () => (await status()).pid !== before.pid, "the app to notice the engine is gone", 15_000);
      const st = await status();
      assert.equal(st.running, false);
      assert.match(st.error ?? "", /stopped/, "the status says the engine stopped");
      assert.ok(st.restarts >= before.restarts + 1, "the crash is counted");
      for (const p of [profiles.cat, profiles.wolf]) {
        await waitUntil(async () => !(await running(p.id)), `${p.name} to be marked closed`, 30_000);
        const h = lastOf(await history(p.id), ["closed", "crashed"]);
        assert.equal(h?.kind, "crashed", `${p.name}: ${JSON.stringify(h)}`);
        assert.match(JSON.stringify(h.detail), /engine stopped/);
      }
      let left = [];
      try {
        await waitUntil(() => (left = stillAlive(browserTree)).length === 0, "the browsers to go with the engine", 30_000);
      } catch {
        assert.fail(`${left.length} browser processes still run after the engine was killed (no engine controls them now): ${left.map((p) => `${p.pid} ${p.exe}`).join(", ")}`);
      }

      await enginePatient(app, "engine.ping");
      const again = await status();
      assert.equal(again.running, true);
      assert.notEqual(again.pid, before.pid);
      await open(profiles.cat.id, "/after-kill");
      assert.ok(web.requests.some((r) => r.url === "/after-kill"), "a profile opens on the new engine");
    } catch (e) {
      await fail(e, "engine-kill");
    } finally {
      await closeAll().catch(() => {});
    }
  });

  it("opens no more profiles at once than the launch concurrency allows", { timeout: 600_000 }, async () => {
    await settleEngine(app);
    try {
      const ids = [profiles.cat.id, profiles.cat2.id];
      // Watched from outside the window (a WebDriver call waits for the one before it).
      const firstSeen = {};
      let polling = true;
      const poller = (async () => {
        while (polling) {
          const now = Date.now();
          for (const id of ids) if (!firstSeen[id] && browsersOf(id).length) firstSeen[id] = now;
          await sleep(100);
        }
      })();
      const t0 = Date.now();
      const results = await app.invoke("profiles_launch_many", { ids, parallel: 1 });
      polling = false;
      await poller;
      assert.equal(results.filter((r) => r.ok).length, 2, JSON.stringify(results));
      // "opened" is written when the engine has the browser up.
      const openedAt = {};
      for (const id of ids) {
        const lines = fs.readFileSync(path.join(app.data, "profiles", id, "history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
        openedAt[id] = Date.parse(lastOf(lines.filter((e) => Date.parse(e.at) >= t0 - 1000), ["opened"])?.at ?? "");
      }
      const [a, b] = [...ids].sort((x, y) => firstSeen[x] - firstSeen[y]);
      assert.ok(firstSeen[a] && firstSeen[b] && openedAt[a] && openedAt[b], `both browsers were seen and opened: ${JSON.stringify({ firstSeen, openedAt })}`);
      assert.ok(
        firstSeen[b] >= openedAt[a] - 300,
        `with 1 at a time the second browser started ${firstSeen[b] - firstSeen[a]} ms after the first, before the first was open (${JSON.stringify({ firstSeen, openedAt })})`,
      );
    } catch (e) {
      await fail(e, "launch-many");
    } finally {
      await closeAll().catch(() => {});
    }
  });

  it("quitting with browsers open closes them cleanly and leaves no process behind", { timeout: 400_000 }, async () => {
    await settleEngine(app);
    try {
      await open(profiles.cat.id, "/before-quit-cat");
      await open(profiles.wolf.id, "/before-quit-wolf");
      const tree = processTree(app.appPids()[0]);
      assert.ok(tree.length >= 4, "the app, its engine and two browsers");
      outsideFiles = openFilesOutside(app);
      await app.session.run("window.__TAURI_INTERNALS__.invoke('quit_app'); return true;").catch(() => {});
      const exited = await waitAppExit(app, 120_000);
      await dropSession(app);
      assert.ok(exited, "the app exits by itself");
      const started = tree.filter((p) => p.exe && !p.exe.includes("WebKitWebDriver") && !p.exe.includes("tauri-driver"));
      let left = [];
      await waitUntil(() => (left = stillAlive(started)).length === 0, "the app's child processes to end", 20_000).catch(() => {});
      assert.deepEqual(left.map((p) => `${p.pid} ${p.exe}`), [], "nothing the app started still runs 20 s after it exited");
      assert.deepEqual(sandboxProcs(app).filter((p) => p.kind !== "other"), [], "no app, engine or browser process of this sandbox");
      for (const p of [profiles.cat, profiles.wolf]) {
        const entries = fs
          .readFileSync(path.join(app.data, "profiles", p.id, "history.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        const h = lastOf(entries, ["closed", "crashed"]);
        assert.equal(h?.kind, "closed", `${p.name} closed normally: ${JSON.stringify(h)}`);
      }
      const prefs = walk(path.join(app.data, "profiles", profiles.wolf.id)).find((f) => f.rel.endsWith(path.join("Default", "Preferences")));
      assert.ok(prefs, "the Camouwolf profile has its Preferences");
      const exitType = JSON.parse(fs.readFileSync(prefs.path, "utf8")).profile?.exit_type;
      assert.equal(exitType, "Normal", "Camouwolf was shut down, not killed (no 'restore pages' next time)");
    } catch (e) {
      await fail(e, "quit");
    } finally {
      if (!app.session) await openPatient(app);
    }
  });

  it("when the app is killed with a browser open, the engine and the browser go too, and the next start opens the profile again", { timeout: 400_000 }, async () => {
    await settleEngine(app);
    try {
      await open(profiles.cat.id, "/before-app-kill");
      const tree = processTree(app.appPids()[0]).filter((p) => p.exe && !p.exe.includes("WebKitWebDriver"));
      kill(app.appPids(), "SIGKILL");
      await dropSession(app);
      let left = [];
      try {
        await waitUntil(() => (left = stillAlive(tree)).length === 0, "everything the app started to end", 30_000);
      } catch {
        assert.fail(`still running after the app was killed: ${left.map((p) => `${p.pid} ${p.exe}`).join(", ")}`);
      }
      await openPatient(app);
      assert.equal(await running(profiles.cat.id), false, "the profile is not shown as running");
      await open(profiles.cat.id, "/after-app-kill");
      await app.stopProfile(profiles.cat.id);
    } catch (e) {
      if (!app.session) await openPatient(app).catch(() => {});
      await fail(e, "app-kill");
    }
  });

  it("a portable session leaves nothing of its own in HOME: only the WebView's and the desktop's files (5)", async () => {
    // What WebKitGTK, GStreamer, Mesa/NVIDIA, IBus, GVFS and gnome-keyring
    // (started on the session bus) write for any GTK app.
    const known = [
      /^\.cache$/,
      /^\.cache\/(gstreamer-1\.0|mesa_shader_cache|mesa_shader_cache_db|nvidia|radv_builtin_shaders64)(\/|$)/,
      /^\.config$/,
      /^\.config\/(ibus|dconf|pulse)(\/|$)/,
      /^\.local$/,
      /^\.local\/share$/,
      /^\.local\/share\/(dev\.camoumanager\.desktop|gvfs-metadata|keyrings)(\/|$)/,
      /^\.nv(\/|$)/,
    ];
    const home = app.home;
    const entries = walk(home).map((f) => f.rel);
    const unknown = entries.filter((rel) => !known.some((re) => re.test(rel)));
    const top = [...new Set(unknown.map((r) => r.split(path.sep).slice(0, 3).join(path.sep)))];
    console.log(`files in the sandbox HOME not from the WebView or the desktop:\n${unknown.map((r) => `  ${r}`).join("\n")}`);
    // At run time (not a failure): what the processes held open outside the sandbox.
    console.log(`open outside the sandbox with two browsers up: ${outsideFiles.join("; ") || "nothing"}`);
    assert.deepEqual(top, [], `written to the sandbox HOME outside data/: ${top.join(", ")}`);
  });
});
