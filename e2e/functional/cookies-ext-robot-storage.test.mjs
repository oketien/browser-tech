// PLAN group G, items 68 and 69: the cookie robot (tasks that open profiles,
// browse a site like a person and close them again, by hand or on a
// schedule, with a log) and site storage (localStorage and IndexedDB, read
// from a closed profile's files, read and changed through the open browser),
// on a local site, with the real browsers.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { waitUntil } from "./harness.mjs";
import { profileDataDir, sqliteRows, startAppRetry, stepLog, testSite, within, withProfile } from "./cookies-ext-lib.mjs";

const log = stepLog("robot-storage");
let app;
let web;

before(async () => {
  app = await startAppRetry({ name: "cookies-ext-robot" });
  web = await testSite();
  log(`app ready; site ${web.url}`);
});

after(async () => {
  await web?.close();
  await app?.stop();
});

async function explained(name, body) {
  try {
    return await body();
  } catch (e) {
    await app.screenshot(name).catch(() => {});
    e.message = `${e.message}\n${app.logs(3000)}`;
    throw e;
  }
}

/* ------------------------------------------------------------ cookie robot (68) */

const FORBIDDEN = ["/robot/logout", "/robot/cart", "/robot/settings", "/robot/account", "/robot/file.zip"];

function task(fields) {
  return {
    id: "",
    name: "Robot",
    enabled: true,
    profileIds: [],
    groupIds: [],
    urls: [],
    pages: 1,
    dwellMin: 3,
    dwellMax: 4,
    scroll: true,
    clickLinks: true,
    headless: true,
    concurrency: 1,
    schedule: { kind: "manual", everyMinutes: 240, at: "09:00", days: [] },
    ...fields,
  };
}

const taskOf = async (id) => (await app.invoke("robot_list")).tasks.find((t) => t.id === id);

/** Waits for the task's run to end; returns what each profile was seen doing. */
async function waitRun(id, timeoutMs = 240_000) {
  const seen = {};
  await waitUntil(
    async () => {
      const t = await taskOf(id);
      for (const [pid, s] of Object.entries(t?.running ?? {})) (seen[pid] ??= new Set()).add(s);
      return t && !t.running && t.last?.finishedAt;
    },
    `robot task ${id} to finish`,
    timeoutMs,
    300,
  );
  return seen;
}

/** The app marks a profile closed when the browser's exit reaches it, a moment after the robot's run ends. */
async function closedSoon(id, what) {
  const t0 = Date.now();
  await waitUntil(async () => !(await app.profile(id)).running, what, 20_000, 200).catch(() => {});
  const still = (await app.profile(id)).running;
  assert.equal(still, false, `${what} (still open ${((Date.now() - t0) / 1000).toFixed(1)} s after the run ended)`);
  log(`${what}: closed ${((Date.now() - t0) / 1000).toFixed(1)} s after the run ended`);
}

const robotHits = (from, prefix = "/robot/") => web.requests.slice(from).filter((r) => r.url.startsWith(prefix));

describe("the cookie robot (68)", { timeout: 900_000 }, () => {
  it("refuses a task without a name or without sites", async () => {
    await assert.rejects(app.invoke("robot_save", { task: task({ name: " ", urls: ["a.com"] }) }), /name/);
    await assert.rejects(app.invoke("robot_save", { task: task({ name: "x", urls: [" "] }) }), /at least one site/);
  });

  it("a manual run opens the group's closed profile without a window, browses like a person, logs it and closes it", () =>
    explained("robot-manual", async () => {
      const g = await app.invoke("groups_save", { input: { name: "Robot group" } });
      const p = await app.createProfile({ name: "Robot cat", engine: "camoucat", groupId: g.id });
      const saved = await app.invoke("robot_save", { task: task({ name: "Local site", groupIds: [g.id], urls: [`${web.url}/robot/`], pages: 2 }) });
      assert.ok(saved.id, "saved with an id");
      assert.equal(saved.nextRunAt, null, "a manual task has no next run");
      const from = web.requests.length;
      const t0 = Date.now();
      await app.invoke("robot_start", { id: saved.id });
      const seen = await waitRun(saved.id);
      log(`manual run took ${((Date.now() - t0) / 1000).toFixed(1)} s; states ${[...(seen[p.id] ?? [])]}`);
      const states = seen[p.id] ?? new Set();
      assert.ok(states.has("browsing"), `the profile was seen browsing (${[...states]})`);

      const last = (await taskOf(saved.id)).last;
      assert.deepEqual(
        { profiles: last.profiles, ok: last.ok, failed: last.failed, visited: last.visited, cancelled: last.cancelled },
        { profiles: 1, ok: 1, failed: 0, visited: 2, cancelled: false },
        JSON.stringify(last),
      );
      const [entry] = await app.invoke("robot_log", { limit: 5 });
      assert.deepEqual(
        { task: entry.taskId, profile: entry.profileId, name: entry.profileName, visited: entry.visited, failed: entry.failed, error: entry.error, cancelled: entry.cancelled },
        { task: saved.id, profile: p.id, name: "Robot cat", visited: 2, failed: [], error: null, cancelled: false },
      );
      assert.ok(entry.startedAt && entry.finishedAt && entry.finishedAt >= entry.startedAt);

      const hits = robotHits(from);
      assert.ok(hits.filter((r) => r.url === "/robot/").length >= 2, `the site was visited twice: ${hits.map((r) => r.url)}`);
      assert.ok(hits.every((r) => /Firefox\//.test(r.headers["user-agent"] ?? "")), "the requests came from the profile's Camoucat");
      const bad = hits.filter((r) => FORBIDDEN.includes(r.url)).map((r) => r.url);
      assert.deepEqual(bad, [], "never follows log out, cart, settings, account or download links");
      await closedSoon(p.id, "the profile the robot opened is closed again");

      const cookies = (await app.invoke("cookies_list", { id: p.id, expired: false })).cookies.map((c) => c.name);
      assert.ok(cookies.includes("robot_seen"), `the site's cookie is kept in the profile: ${cookies}`);
      const hist = await app.invoke("profiles_history", { id: p.id, limit: 20 });
      const robotEntry = hist.find((h) => h.kind === "robot");
      assert.equal(robotEntry?.detail?.visited, 2, `history notes the robot: ${JSON.stringify(hist)}`);
      assert.equal(hist.find((h) => h.kind === "opened")?.detail?.headless, true, "opened without a window, as the task asks");
      const places = sqliteRows(path.join(profileDataDir(app, p.id), "places.sqlite"), "SELECT url FROM moz_places").map((r) => r.url);
      assert.ok(places.includes(`${web.url}/robot/`), `the browser's own history has the site: ${places}`);
    }));

  it("browses in a new tab of a profile the user has open, and leaves it open", () =>
    explained("robot-open", async () => {
      const p = await app.createProfile({ name: "Robot wolf open", engine: "camouwolf" });
      const saved = await app.invoke("robot_save", { task: task({ name: "In an open profile", profileIds: [p.id], urls: [`${web.url}/robot/second/`], pages: 1, dwellMin: 3, dwellMax: 3, headless: false }) });
      await withProfile(app, p.id, async ({ context }) => {
        const before = context.pages().length;
        const from = web.requests.length;
        await app.invoke("robot_start", { id: saved.id });
        await waitRun(saved.id);
        const last = (await taskOf(saved.id)).last;
        assert.deepEqual({ ok: last.ok, visited: last.visited, failed: last.failed }, { ok: 1, visited: 1, failed: 0 }, JSON.stringify(last));
        assert.equal((await app.profile(p.id)).running, true, "the user's open profile stays open");
        assert.equal(context.pages().length, before, "the robot's tab is closed after the run");
        const hits = robotHits(from, "/robot/second/");
        assert.ok(hits.length >= 1 && hits.every((r) => /Chrome\//.test(r.headers["user-agent"] ?? "")), "visited by the profile's Camouwolf");
        const live = await app.invoke("cookies_list", { id: p.id, expired: false });
        assert.equal(live.live, true);
        assert.ok(live.cookies.some((c) => c.name === "robot_second"), "the site's cookie is in the open profile");
      });
      const urls = sqliteRows(path.join(profileDataDir(app, p.id), "Default", "History"), "SELECT url FROM urls").map((r) => r.url);
      assert.ok(urls.includes(`${web.url}/robot/second/`), `Camouwolf's own history has the site: ${urls}`);
    }));

  it("stop cancels a run, logs it as cancelled and closes the profile it opened", () =>
    explained("robot-stop", async () => {
      const p = await app.createProfile({ name: "Robot stop", engine: "camoucat" });
      const saved = await app.invoke("robot_save", { task: task({ name: "Long run", profileIds: [p.id], urls: [`${web.url}/robot/`], pages: 5, dwellMin: 30, dwellMax: 40 }) });
      await app.invoke("robot_start", { id: saved.id });
      await waitUntil(async () => (await taskOf(saved.id))?.running?.[p.id] === "browsing", "the robot to browse", 120_000, 300);
      await assert.rejects(app.invoke("robot_start", { id: saved.id }), /already running/, "a running task does not start twice");
      const t0 = Date.now();
      await app.invoke("robot_stop", { id: saved.id });
      await waitRun(saved.id, 90_000);
      const stopSeconds = (Date.now() - t0) / 1000;
      assert.ok(stopSeconds < 40, `stopping takes ${stopSeconds.toFixed(1)} s, well under the 5 x 30 s run`);
      const last = (await taskOf(saved.id)).last;
      assert.equal(last.cancelled, true, JSON.stringify(last));
      const entry = (await app.invoke("robot_log", { limit: 5 })).find((e) => e.taskId === saved.id);
      assert.equal(entry?.cancelled, true, JSON.stringify(entry));
      await closedSoon(p.id, "the profile the stopped robot opened is closed again");
    }));

  it("runs by itself on a daily schedule, and counts the next run from there; interval and switch-off work", () =>
    explained("robot-schedule", async () => {
      // A daily time two minutes ahead (local time, as the app reads it).
      let at = new Date(Date.now() + 120_000);
      if (at.getDate() !== new Date().getDate()) {
        await new Promise((r) => setTimeout(r, 180_000));
        at = new Date(Date.now() + 120_000);
      }
      const hhmm = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
      const p = await app.createProfile({ name: "Robot daily", engine: "camouwolf" });
      const from = web.requests.length;
      const saved = await app.invoke("robot_save", {
        task: task({ name: "Daily", profileIds: [p.id], urls: [`${web.url}/robot/article-1`], pages: 1, dwellMin: 3, dwellMax: 3, clickLinks: false, schedule: { kind: "daily", everyMinutes: 240, at: hhmm, days: [] } }),
      });
      const next = Date.parse(saved.nextRunAt);
      assert.ok(next > Date.now() && next - Date.now() <= 125_000, `the next run is today at ${hhmm} (${saved.nextRunAt})`);
      await waitUntil(async () => (await taskOf(saved.id))?.last?.finishedAt, "the scheduled run", 330_000, 1000);
      const t = await taskOf(saved.id);
      assert.equal(t.last.visited, 1, JSON.stringify(t.last));
      assert.ok(Date.parse(t.last.startedAt) >= next - 1000, "it started at the planned time, not before");
      assert.ok(Date.parse(t.last.startedAt) - next < 60_000, `within a minute of ${saved.nextRunAt} (started ${t.last.startedAt})`);
      assert.ok(Date.parse(t.nextRunAt) - Date.now() > 23 * 3600_000, `the next run is tomorrow (${t.nextRunAt})`);
      assert.ok(robotHits(from, "/robot/article-1").length >= 1, "the site was visited");
      assert.ok((await app.invoke("robot_log", { limit: 10 })).some((e) => e.taskId === saved.id && e.profileId === p.id && e.visited === 1));

      const iv = await app.invoke("robot_save", { task: task({ name: "Interval", profileIds: [p.id], urls: ["example.org"], schedule: { kind: "interval", everyMinutes: 2, at: "09:00", days: [] } }) });
      assert.equal(iv.schedule.everyMinutes, 5, "intervals are at least 5 minutes");
      const ivNext = Date.parse(iv.nextRunAt) - Date.now();
      assert.ok(ivNext > 4 * 60_000 && ivNext <= 5 * 60_000, `next run in 5 minutes (${iv.nextRunAt})`);
      await app.invoke("robot_set_enabled", { id: iv.id, enabled: false });
      assert.equal((await taskOf(iv.id)).nextRunAt, null, "a switched-off task has no next run");
      await app.invoke("robot_set_enabled", { id: iv.id, enabled: true });
      assert.ok((await taskOf(iv.id)).nextRunAt, "switched on again: planned again");
      await app.invoke("robot_delete", { id: iv.id });
      assert.equal(await taskOf(iv.id), undefined, "deleted");
      assert.ok(fs.readFileSync(path.join(app.data, "robots.json"), "utf8").includes(saved.id), "tasks are kept in robots.json");
    }));

  it("clears its log", async () => {
    assert.ok((await app.invoke("robot_log", { limit: 50 })).length >= 1);
    await app.invoke("robot_clear_log");
    assert.deepEqual(await app.invoke("robot_log", { limit: 50 }), []);
  });
});

/* ------------------------------------------------------------ site storage (69) */

/** What the site's own script sees in its storage (see /storage-check in the lib). */
async function siteSees(page) {
  await page.goto(`${web.url}/storage-check`);
  await page.waitForFunction(() => document.title === "check-done", null, { timeout: 15_000 });
  return JSON.parse(await page.textContent("#out"));
}

for (const engine of ["camoucat", "camouwolf"]) {
  describe(`${engine}: site storage (69)`, { timeout: 300_000 }, () => {
    it("reads and changes localStorage and IndexedDB through the open browser, reads them from the closed profile, and the browser keeps them", () =>
      explained(`storage-${engine}`, async () => {
        const p = await app.createProfile({ name: `Storage ${engine}`, engine });
        const origin = web.url;
        const call = (method, params) => app.invoke("storage_call", { id: p.id, method, params: { origin, ...params } });
        const big = `${"x".repeat(6000)}end`;
        await withProfile(app, p.id, async ({ page }) => {
          await page.goto(`${web.url}/storage`);
          await page.waitForFunction(() => document.title === "storage-done");
          const origins = await app.invoke("storage_origins", { id: p.id });
          assert.equal(origins.live, true);
          assert.ok(origins.origins.some((o) => o.origin === origin), `the site is listed: ${JSON.stringify(origins)}`);
          const items = (await app.invoke("storage_local_get", { id: p.id, origin })).items;
          assert.deepEqual(Object.fromEntries(items.map((i) => [i.key, i.value])), { page_key: "page value", unicode: "Tiếng Việt ✓" }, "the page's localStorage, read live");

          assert.equal((await call("localSet", { set: { app_key: "từ ứng dụng ✓", big }, remove: ["unicode"] })).count, 3);
          const afterLocal = await siteSees(page);
          assert.deepEqual(afterLocal.local, { app_key: "từ ứng dụng ✓", big, page_key: "page value" }, "the site sees what the app wrote, and not the removed key");

          const dbs = (await call("idbList", {})).databases;
          assert.equal(dbs.length, 1, JSON.stringify(dbs));
          assert.equal(dbs[0].name, "shop");
          assert.equal(dbs[0].version, 3);
          const stores = Object.fromEntries(dbs[0].stores.map((s) => [s.name, s]));
          assert.deepEqual({ keyPath: stores.items.keyPath, count: stores.items.count, index: stores.items.indexes[0]?.name }, { keyPath: "id", count: 2, index: "by_name" });
          assert.deepEqual({ keyPath: stores.kv.keyPath, count: stores.kv.count }, { keyPath: null, count: 1 });

          const read = await call("idbRead", { db: "shop", store: "items", offset: 0, limit: 50 });
          assert.equal(read.total, 2);
          const apple = read.records.find((r) => r.key === 1).value;
          assert.deepEqual(apple.added, { $date: "2026-01-02T03:04:05.000Z" }, "a Date travels tagged");
          assert.deepEqual(apple.tags, { $set: ["a"] }, "a Set travels tagged");
          assert.equal((await call("idbRead", { db: "shop", store: "items", offset: 1, limit: 1 })).records[0].key, 2, "paging");

          await call("idbWrite", { db: "shop", store: "items", put: [{ key: 3, value: { id: 3, name: "plum", when: { $date: "2026-05-06T07:08:09.000Z" } } }], delete: [2] });
          await call("idbWrite", { db: "shop", store: "kv", put: [{ key: "k2", value: "second" }] });
          const seen = await siteSees(page);
          assert.equal(seen.error, undefined, JSON.stringify(seen));
          assert.deepEqual(seen.items.map((x) => x.id.value), [1, 3], "the site sees the added record and not the deleted one");
          assert.deepEqual(seen.kv, ["plain", "second"]);
          assert.deepEqual(seen.items[0].added, { type: "Date", value: "2026-01-02T03:04:05.000Z" }, "the site's own record is untouched");
          assert.deepEqual(
            seen.items[1].when,
            { type: "Date", value: "2026-05-06T07:08:09.000Z" },
            `a {"$date": ...} value the app writes must reach the site as a Date, as idbRead shows it (the site's script got ${JSON.stringify(seen.items[1])})`,
          );

          // A second database, emptied and dropped.
          await within(
            page.evaluate(() => new Promise((ok) => { const r = indexedDB.open("scratch", 1); r.onupgradeneeded = () => r.result.createObjectStore("s"); r.onsuccess = () => { r.result.close(); ok(true); }; })),
            15_000,
            "make scratch db",
          );
          assert.deepEqual((await call("idbList", {})).databases.map((d) => d.name), ["scratch", "shop"]);
          await call("idbWrite", { db: "scratch", deleteDatabase: true });
          assert.deepEqual((await call("idbList", {})).databases.map((d) => d.name), ["shop"], "the database was deleted");
          await assert.rejects(call("idbRead", { db: "nope", store: "x" }), /no such database/, "reading a missing database does not create it");
          assert.deepEqual((await call("idbList", {})).databases.map((d) => d.name), ["shop"], "and leaves nothing behind");
        });

        const closed = await app.invoke("storage_origins", { id: p.id });
        assert.equal(closed.live, false);
        const o = closed.origins.find((x) => x.origin === origin);
        assert.ok(o, `the closed profile lists the site: ${JSON.stringify(closed)}`);
        assert.equal(o.local, 3, "three localStorage keys on disk");
        if (engine === "camoucat") assert.deepEqual(o.idb, ["shop"], "Firefox's IndexedDB names are read from disk");
        else assert.equal(o.idb, null, "Chromium's IndexedDB names are only known while open (documented)");
        const items = (await app.invoke("storage_local_get", { id: p.id, origin })).items;
        assert.deepEqual(items, [
          { key: "app_key", value: "từ ứng dụng ✓" },
          { key: "big", value: big },
          { key: "page_key", value: "page value" },
        ], "localStorage read from the closed profile's files");
        await assert.rejects(
          app.invoke("storage_call", { id: p.id, method: "localSet", params: { origin, set: { x: "1" } } }),
          /not_running.*open/,
          "changing a closed profile's site data asks to open it (by design)",
        );

        await withProfile(app, p.id, async ({ page }) => {
          const again = await siteSees(page);
          assert.equal(again.local.app_key, "từ ứng dụng ✓", "the browser kept the app's value across a restart");
          assert.deepEqual(again.items.map((x) => x.id.value), [1, 3], "and the IndexedDB changes");
        });
        const hist = await app.invoke("profiles_history", { id: p.id, limit: 50 });
        assert.ok(hist.some((h) => h.kind === "site_data_changed"), "site data changes are in the profile's history");
      }));
  });
}
