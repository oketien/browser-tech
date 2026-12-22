// PLAN group A: settings that persist and take effect (11), start at login
// (4), the window and the tray (2, 3), the local API switch, the engine's
// Node.js path and telemetry, trash and log upkeep.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { freePort, waitUntil } from "./harness.mjs";
import {
  clickTitlebarClose,
  dropSession,
  logText,
  openPatient,
  openWithArgs,
  enginePatient,
  restartPatient,
  settleEngine,
  sleep,
  startAppPatient,
  waitAppExit,
  windowVisible,
} from "./app-helpers.mjs";

let app;

before(async () => {
  app = await startAppPatient({ name: "app-settings" });
});

after(async () => {
  await app?.stop();
});

const settingsFile = () => path.join(app.data, "settings.json");
const readSettingsFile = () => JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
const statOrNull = (p) => {
  try {
    const s = fs.statSync(p);
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
};
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** What the harness needs to drive the app, put back after a reset. */
const harnessSettings = () => ({
  onboardingDone: true,
  checkUpdatesOnStart: false,
  checkBrowserUpdates: false,
  autoUpdateGeoip: false,
  showTips: false,
  soundEnabled: false,
  apiEnabled: true,
  apiPort: app.apiPort,
  apiToken: app.apiToken,
});

async function fail(e, name) {
  await app.screenshot(name).catch(() => {});
  throw new Error(`${e.message}\n${app.logs(3000)}`);
}

describe("settings", { timeout: 2_400_000 }, () => {
  it("keeps changed settings across a restart, unknown keys included, with the API token sealed on disk (11)", { timeout: 180_000 }, async () => {
    try {
      const patch = {
        logRetentionDays: 9,
        trashRetentionDays: 12,
        launchParallel: 7,
        theme: "dark",
        accentColor: "#123456",
        soundVolume: 0.25,
        askProfileForLinks: false,
        futureOption: { kept: [1, 2] },
      };
      const returned = await app.invoke("update_settings", { patch });
      for (const [k, v] of Object.entries(patch)) assert.deepEqual(returned[k], v, `update_settings gives back ${k}`);

      const clamped = await app.invoke("update_settings", { patch: { launchParallel: 99, logRetentionDays: 0, uiScale: 9 } });
      assert.deepEqual([clamped.launchParallel, clamped.logRetentionDays, clamped.uiScale], [10, 1, 1.4], "out-of-range values are clamped");
      await app.invoke("update_settings", { patch: { launchParallel: 7, logRetentionDays: 9, uiScale: 1 } });

      const disk = readSettingsFile();
      for (const [k, v] of Object.entries(patch)) assert.deepEqual(disk[k], v, `settings.json holds ${k}`);
      assert.ok(String(disk.apiToken).startsWith("vault1:"), `apiToken is sealed in settings.json, found ${String(disk.apiToken).slice(0, 12)}…`);
      assert.ok(!fs.readFileSync(settingsFile(), "utf8").includes(app.apiToken), "the API token is not in settings.json in plain text");
      assert.equal(fs.statSync(settingsFile()).mode & 0o777, 0o600, "settings.json is 0600");

      await restartPatient(app);
      const s = await app.invoke("get_settings");
      for (const [k, v] of Object.entries(patch)) assert.deepEqual(s[k], v, `${k} survives a restart`);
      assert.equal(s.apiToken, app.apiToken, "the sealed API token reads back after a restart");
    } catch (e) {
      await fail(e, "settings-persist");
    }
  });

  it("applies the log level at once: debug lines appear, and stop again at info (12)", { timeout: 60_000 }, async () => {
    const debugAfter = (mark) => {
      const t = logText(app);
      const i = t.indexOf(mark);
      return i < 0 ? null : t.slice(i).split("\n").filter((l) => /\bDEBUG\b/.test(l));
    };
    await app.invoke("update_settings", { patch: { logLevel: "debug" } });
    const m1 = `level-debug-${Date.now()}`;
    await app.invoke("log_from_frontend", { level: "info", message: m1 });
    await enginePatient(app, "engine.ping");
    await waitUntil(() => debugAfter(m1)?.some((l) => l.includes("engine call")), "a DEBUG \"engine call\" line once the level is debug", 15_000);

    await app.invoke("update_settings", { patch: { logLevel: "info" } });
    const m2 = `level-info-${Date.now()}`;
    await app.invoke("log_from_frontend", { level: "info", message: m2 });
    await enginePatient(app, "engine.ping");
    await app.invoke("log_from_frontend", { level: "debug", message: `hidden-debug-${m2}` });
    const m3 = `level-info-end-${Date.now()}`;
    await app.invoke("log_from_frontend", { level: "info", message: m3 });
    await waitUntil(() => logText(app).includes(m3), "the closing mark in the log", 15_000);
    const t = logText(app);
    const between = t.slice(t.indexOf(m2), t.indexOf(m3));
    assert.ok(!/\bDEBUG\b/.test(between), `no DEBUG lines at level info, got:\n${between}`);
  });

  it("deletes log files older than the retention days when the setting changes (12)", { timeout: 60_000 }, async () => {
    const dir = path.join(app.data, "logs");
    const old = path.join(dir, "camou-manager.log.2026-01-01");
    const recent = path.join(dir, "camou-manager.log.2026-01-02");
    const other = path.join(dir, "notes.txt");
    for (const f of [old, recent, other]) fs.writeFileSync(f, "old line\n");
    const days = (n) => new Date(Date.now() - n * 86_400_000);
    fs.utimesSync(old, days(20), days(20));
    fs.utimesSync(recent, days(3), days(3));
    fs.utimesSync(other, days(20), days(20));
    await app.invoke("update_settings", { patch: { logRetentionDays: 7 } });
    await waitUntil(() => !fs.existsSync(old), "the 20-day-old log file to be deleted", 10_000);
    assert.ok(fs.existsSync(recent), "a 3-day-old log file stays");
    assert.ok(fs.existsSync(other), "files that are not logs stay");
    fs.rmSync(recent);
    fs.rmSync(other);
  });

  it("writes and removes the start-at-login entry inside the sandbox HOME, and restores it at start (4)", { timeout: 180_000 }, async () => {
    const entry = path.join(app.home, ".config", "autostart", "Camou Manager.desktop");
    const realEntry = path.join(os.homedir(), ".config", "autostart", "Camou Manager.desktop");
    const realBefore = statOrNull(realEntry);
    try {
      assert.equal(await app.invoke("autostart_enabled"), false, "off at first");
      await app.invoke("update_settings", { patch: { launchAtLogin: true } });
      await waitUntil(() => fs.existsSync(entry), `the autostart entry ${entry}`, 10_000);
      const text = fs.readFileSync(entry, "utf8");
      assert.match(text, new RegExp(`^Exec=${escapeRe(app.exe)} --hidden$`, "m"), `the entry starts this executable hidden:\n${text}`);
      assert.equal(await app.invoke("autostart_enabled"), true);

      // The entry follows the setting at every start, also when removed elsewhere.
      fs.rmSync(entry);
      await restartPatient(app);
      await waitUntil(() => fs.existsSync(entry), "the start to write the entry again", 10_000);

      await app.invoke("update_settings", { patch: { launchAtLogin: false } });
      await waitUntil(() => !fs.existsSync(entry), "the entry to be removed", 10_000);
      assert.equal(await app.invoke("autostart_enabled"), false);
      assert.deepEqual(statOrNull(realEntry), realBefore, "the user's own ~/.config/autostart entry is untouched");
    } catch (e) {
      await fail(e, "autostart");
    }
  });

  it("a start at login (--hidden) stays in the tray and shows the window when asked (3, 4)", { timeout: 180_000 }, async () => {
    try {
      await app.quit();
      await openWithArgs(app, ["--hidden"]);
      assert.equal((await app.invoke("app_info")).startedHidden, true, "app_info says it started hidden");
      // The window shows itself after 8 s only when the page never reports in.
      await sleep(9_000);
      assert.equal(await windowVisible(app), false, "the window stays hidden");
      await app.invoke("show_window");
      await waitUntil(() => windowVisible(app), "the window to show", 10_000);
    } catch (e) {
      await fail(e, "hidden-start");
    } finally {
      await app.quit();
      await openPatient(app);
    }
  });

  it("closing the window hides it to the tray while 'close to tray' is on (2, 3)", { timeout: 60_000 }, async () => {
    try {
      assert.equal(await windowVisible(app), true, "visible at first");
      await clickTitlebarClose(app);
      await waitUntil(async () => !(await windowVisible(app)), "the window to hide", 10_000);
      await sleep(1500);
      assert.ok(app.appPids().length > 0, "the app keeps running in the tray");
      await app.api("GET", "/api/v1/status");
      await app.invoke("show_window");
      await waitUntil(() => windowVisible(app), "the window to show again", 10_000);
    } catch (e) {
      await fail(e, "close-to-tray");
    }
  });

  it("closing the window quits the app when 'close to tray' is off, and the API file goes with it", { timeout: 180_000 }, async () => {
    try {
      await app.invoke("update_settings", { patch: { closeToTray: false } });
      await clickTitlebarClose(app);
      assert.ok(await waitAppExit(app, 30_000), "the app exits after its window closes");
      assert.ok(!fs.existsSync(path.join(app.data, "api.json")), "api.json is removed when the app quits");
      await dropSession(app);
      await openPatient(app);
      assert.equal((await app.invoke("get_settings")).closeToTray, false, "the setting persisted");
      await app.invoke("update_settings", { patch: { closeToTray: true } });
    } catch (e) {
      await fail(e, "close-quits");
    }
  });

  it("turns the local API off and on, moves its port and changes its token", { timeout: 60_000 }, async () => {
    const apiJson = path.join(app.data, "api.json");
    const discovery = () => JSON.parse(fs.readFileSync(apiJson, "utf8"));
    assert.equal(fs.statSync(apiJson).mode & 0o777, 0o600, "api.json is 0600");
    assert.deepEqual([discovery().port, discovery().token], [app.apiPort, app.apiToken], "api.json names this server");

    await app.invoke("update_settings", { patch: { apiEnabled: false } });
    await waitUntil(async () => !(await app.invoke("api_status")).running, "the API to stop", 10_000);
    await assert.rejects(fetch(`http://127.0.0.1:${app.apiPort}/api/v1/status`, { signal: AbortSignal.timeout(3000) }), "the port no longer answers");
    assert.ok(!fs.existsSync(apiJson), "api.json is removed while the API is off");

    const port = await freePort();
    await app.invoke("update_settings", { patch: { apiEnabled: true, apiPort: port } });
    await waitUntil(async () => {
      const s = await app.invoke("api_status");
      return s.running && s.port === port;
    }, "the API on the new port", 10_000);
    app.apiPort = port;
    await app.api("GET", "/api/v1/status");
    assert.equal(discovery().port, port, "api.json names the new port");

    const oldToken = app.apiToken;
    const s = await app.invoke("api_regenerate_token");
    assert.ok(s.apiToken && s.apiToken !== oldToken, "a new token");
    await waitUntil(
      async () => (await fetch(`http://127.0.0.1:${port}/api/v1/status`, { headers: { Authorization: `Bearer ${oldToken}` } })).status === 401,
      "the old token to be refused",
      10_000,
    );
    app.apiToken = s.apiToken;
    await app.api("GET", "/api/v1/status");
    assert.equal(discovery().token, s.apiToken, "api.json has the new token");
  });

  it("runs the engine on the Node.js set in Settings, after an automatic engine restart", { timeout: 600_000 }, async () => {
    const alt = path.join(app.work, "node-alt", "node");
    fs.mkdirSync(path.dirname(alt), { recursive: true });
    fs.symlinkSync(process.execPath, alt);
    await settleEngine(app);
    try {
      await app.invoke("update_settings", { patch: { nodePath: alt } });
      await waitUntil(async () => {
        const s = await app.invoke("engine_status");
        return s.running && s.nodePath === alt;
      }, `the engine to run on ${alt}`, 240_000);
      assert.equal((await enginePatient(app, "engine.info")).nodeVersion, process.versions.node);
    } finally {
      await app.invoke("update_settings", { patch: { nodePath: "" } });
    }
    await waitUntil(async () => {
      const s = await app.invoke("engine_status");
      return s.running && s.nodePath !== alt;
    }, "the engine back on the default Node.js", 240_000);
    await settleEngine(app);
  });

  it("says so when the Node.js path in Settings is not a Node.js (it is used silently otherwise)", { timeout: 600_000 }, async () => {
    const bad = path.join(app.work, "no-such-dir", "node");
    const mark = `nodepath-${Date.now()}`;
    await settleEngine(app);
    await app.invoke("log_from_frontend", { level: "info", message: mark });
    try {
      await app.invoke("update_settings", { patch: { nodePath: bad } });
      // The engine restarts on whatever Node.js it finds next.
      await sleep(3000);
      await waitUntil(async () => (await app.invoke("engine_status")).running, "the engine to run again", 240_000);
      await enginePatient(app, "engine.ping");
      const status = await app.invoke("engine_status");
      const t = logText(app);
      const logged = t.slice(t.indexOf(mark)).split("\n").filter((l) => l.includes(bad) || /node(\.js)? path/i.test(l));
      assert.ok(
        status.nodePath === bad || (status.error ?? "").includes(bad) || logged.length > 0,
        `the engine runs on ${status.nodePath} although Settings name ${bad}; no error in engine_status (${status.error}) and no line about it in the log`,
      );
    } finally {
      await settleEngine(app);
      await app.invoke("update_settings", { patch: { nodePath: "" } });
      await sleep(1000);
      await settleEngine(app);
    }
  });

  it("passes the telemetry choice to the engine (it restarts with the new value) (18)", { timeout: 600_000 }, async () => {
    await settleEngine(app);
    assert.equal((await enginePatient(app, "engine.info")).telemetry, false, "off by default");
    try {
      await app.invoke("update_settings", { patch: { telemetryEnabled: true } });
      await waitUntil(async () => (await app.engine("engine.info")).telemetry === true, "the engine to report telemetry on", 240_000);
    } finally {
      await settleEngine(app).catch(() => {});
      await app.invoke("update_settings", { patch: { telemetryEnabled: false } });
    }
    await waitUntil(async () => (await app.engine("engine.info")).telemetry === false, "the engine to report telemetry off again", 240_000);
  });

  it("empties profiles that sat in the trash longer than the retention days, at the next start", { timeout: 180_000 }, async () => {
    try {
      const old = await app.createProfile({ name: "Trash old" });
      const recent = await app.createProfile({ name: "Trash recent" });
      await app.invoke("profiles_trash", { ids: [old.id, recent.id] });
      await app.invoke("update_settings", { patch: { trashRetentionDays: 5 } });
      await app.quit();
      const setDeletedAt = (id, daysAgo) => {
        const f = path.join(app.data, "profiles", id, "profile.json");
        const p = JSON.parse(fs.readFileSync(f, "utf8"));
        assert.ok(p.deletedAt, `profile ${id} is in the trash on disk`);
        p.deletedAt = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
        fs.writeFileSync(f, JSON.stringify(p, null, 2));
      };
      setDeletedAt(old.id, 10);
      setDeletedAt(recent.id, 2);
      await openPatient(app);
      await waitUntil(async () => !(await app.invoke("profiles_list")).some((p) => p.id === old.id), "the 10-day-old trashed profile to be emptied", 20_000);
      assert.ok(!fs.existsSync(path.join(app.data, "profiles", old.id)), "its folder is gone");
      const kept = (await app.invoke("profiles_list")).find((p) => p.id === recent.id);
      assert.ok(kept?.deletedAt, "the 2-day-old one is still in the trash");
    } catch (e) {
      await fail(e, "trash");
    }
  });

  it("starts on defaults and keeps a copy when settings.json is unreadable", { timeout: 180_000 }, async () => {
    try {
      await app.quit();
      const broken = "{ this is not json";
      fs.writeFileSync(settingsFile(), broken);
      await openPatient(app);
      const s = await app.invoke("get_settings");
      assert.equal(s.trashRetentionDays, 30, "defaults are in use");
      await app.invoke("update_settings", { patch: harnessSettings() });
      const copies = fs.readdirSync(app.data).filter((n) => /^settings\.broken-.+\.json$/.test(n));
      assert.equal(copies.length, 1, `one copy of the unreadable file, found ${copies}`);
      assert.equal(fs.readFileSync(path.join(app.data, copies[0]), "utf8"), broken, "the copy holds the unreadable text");
      await app.api("GET", "/api/v1/status");
    } catch (e) {
      await fail(e, "broken-settings");
    }
  });

  it("puts defaults back on reset and applies them (start at login and the API off), keeping onboarding", { timeout: 60_000 }, async () => {
    const entry = path.join(app.home, ".config", "autostart", "Camou Manager.desktop");
    await app.invoke("update_settings", { patch: { launchAtLogin: true, logLevel: "debug", theme: "light" } });
    await waitUntil(() => fs.existsSync(entry), "the autostart entry", 10_000);
    const s = await app.invoke("reset_settings");
    try {
      assert.deepEqual(
        [s.launchAtLogin, s.apiEnabled, s.logLevel, s.theme, s.onboardingDone, s.lastSeenVersion !== ""],
        [false, false, "info", "system", true, true],
        "defaults, with onboarding and the last seen version kept",
      );
      await waitUntil(() => !fs.existsSync(entry), "the autostart entry to go", 10_000);
      await waitUntil(async () => !(await app.invoke("api_status")).running, "the API to stop", 10_000);
    } finally {
      await app.invoke("update_settings", { patch: harnessSettings() });
    }
    await waitUntil(async () => (await app.invoke("api_status")).running, "the API back for the harness", 10_000);
  });
});
