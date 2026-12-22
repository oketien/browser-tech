// PLAN group C with real browsers, both engines: what pages store survives a
// close, a relaunch and an app restart; a clone with data takes it along
// under a new fingerprint (item 21); a temporary profile keeps nothing
// (item 31); clear-on-close removes each kind it names and nothing else
// (item 31); a group's shared bookmarks appear in the browser and follow
// the group's changes (item 32); an engine switch carries cookies and
// bookmarks (item 18b); edits reach the browser; a running profile cannot be
// trashed.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { webServer } from "./harness.mjs";
import { filesContaining, filesUnder, profileDir, readSiteData, restart, scratchDir, sha256, start, waitUntil, withProfile, writeSiteData } from "./profiles-lib.mjs";

let app;
let web;
let scratch;
/** A 16x16 PNG, the icon of the pages under /iconpage. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==", "base64");

before(async () => {
  app = await start({ name: "profiles-data", settings: { language: "en" } });
  web = await webServer({
    "/iconpage": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end('<!doctype html><html><head><title>Icon page</title><link rel="icon" href="/fav.png"></head><body>icon page</body></html>');
    },
    "/fav.png": (req, res) => {
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=3600" });
      res.end(PNG);
    },
    "/set": (req, res) => {
      const v = new URL(req.url, "http://x").searchParams.get("v");
      res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": `srv=${v}; Max-Age=864000; Path=/; SameSite=Lax` });
      res.end("<!doctype html><title>set</title><p>set</p>");
    },
  });
  scratch = scratchDir("data");
});

after(async () => {
  await web?.close();
  await app?.stop();
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});

const ENGINES = ["camoucat", "camouwolf"];
const view = async (id) => (await app.invoke("profiles_list")).find((p) => p.id === id);
const dataDir = (id) => path.join(profileDir(app, id), "data");
const newToken = () => `t${crypto.randomBytes(6).toString("hex")}`;
async function create(settings) {
  const r = await app.invoke("profiles_create", { input: { settings, count: 1 } });
  assert.equal(r.ids.length, 1, `create failed: ${r.error}`);
  return r.ids[0];
}

/** Sets a server cookie (srv) and the page's own data (ck cookie, localStorage, IndexedDB). */
async function storeAll(page, token) {
  await page.goto(`${web.url}/set?v=${token}`);
  await page.goto(`${web.url}/site`);
  await writeSiteData(page, token);
}

/** What the server is sent and what the page reads back. */
async function seenAll(page) {
  const marker = `/check-${newToken()}`;
  await page.goto(`${web.url}${marker}`);
  const sent = web.requests.find((q) => q.url === marker)?.headers.cookie ?? "";
  const srv = /(?:^|; )srv=([^;]+)/.exec(sent)?.[1] ?? null;
  return { srv, ...(await readSiteData(page)) };
}
const all = (token) => ({ srv: token, cookie: token, local: token, idb: token });
const none = { srv: null, cookie: null, local: null, idb: null };

/** Runs SQL on a copy of a closed browser's SQLite file (with its WAL or journal). */
function sqlite(file, sql, ...args) {
  const dir = fs.mkdtempSync(path.join(scratch, "db-"));
  try {
    const copy = path.join(dir, path.basename(file));
    for (const ext of ["", "-wal", "-journal"]) if (fs.existsSync(file + ext)) fs.copyFileSync(file + ext, copy + ext);
    const db = new DatabaseSync(copy);
    try {
      return db.prepare(sql).all(...args);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs SQL on a copy of a closed Firefox profile's places.sqlite. */
function places(id, sql, ...args) {
  return sqlite(path.join(dataDir(id), "places.sqlite"), sql, ...args);
}

/** Camoucat: the group's folder (guid camou_group0) and what is in it, as "path title url" lines. */
function catGroupFolder(id) {
  const rows = places(id, "SELECT b.id, b.type, b.parent, b.title, b.guid, p.url FROM moz_bookmarks b LEFT JOIN moz_places p ON p.id = b.fk ORDER BY b.parent, b.position");
  const folder = rows.find((r) => r.guid === "camou_group0");
  if (!folder) return null;
  const toolbar = rows.find((r) => r.guid === "toolbar_____");
  const lines = [];
  const walk = (parent, prefix) => {
    for (const r of rows.filter((x) => x.parent === parent)) {
      if (r.type === 2) walk(r.id, `${prefix}${r.title}/`);
      else lines.push(`${prefix}${r.title} ${r.url}`);
    }
  };
  walk(folder.id, "");
  return { title: folder.title, onToolbar: folder.parent === toolbar?.id, items: lines.sort() };
}

/** Camouwolf: the bookmark tree as the running browser has it (chrome://bookmarks). */
async function wolfTree(page) {
  await page.goto("chrome://bookmarks");
  return page.evaluate(() => new Promise((resolve) => chrome.bookmarks.getTree(resolve)));
}
function wolfBar(tree) {
  return tree[0].children.find((c) => c.folderType === "bookmarks-bar" || c.id === "1");
}
function wolfFolderItems(folder) {
  const lines = [];
  const walk = (n, prefix) => {
    for (const c of n.children ?? []) {
      if (c.url) lines.push(`${prefix}${c.title} ${c.url}`);
      else walk(c, `${prefix}${c.title}/`);
    }
  };
  walk(folder, "");
  return lines.sort();
}

/* ------------------------------------------------------------------ */

const persisted = {};

describe("what pages store survives closing the browser (both engines)", { timeout: 600_000 }, () => {
  for (const engine of ENGINES) {
    it(`${engine}: server cookie, page cookie, localStorage and IndexedDB come back on the next launch`, async () => {
      const id = await create({ engine, name: `Persist ${engine}` });
      const token = newToken();
      await withProfile(app, id, async ({ page }) => {
        await storeAll(page, token);
        assert.deepEqual(await seenAll(page), all(token), "the page could not store its data");
      });
      await withProfile(app, id, async ({ page }) => {
        assert.deepEqual(await seenAll(page), all(token), "data lost between two launches");
      });
      persisted[engine] = { id, token };
    });
  }
});

describe("clone with its browser data (item 21)", { timeout: 600_000 }, () => {
  for (const engine of ENGINES) {
    it(`${engine}: the clone has the data under a new fingerprint; a clone without data starts empty`, async () => {
      const src = persisted[engine];
      assert.ok(src, "the profile with data was not made");
      const r = await app.invoke("profiles_clone", { input: { id: src.id, count: 1, namePattern: "{name} with data", copyData: true, newFingerprint: true } });
      assert.equal(r.ids.length, 1, `clone failed: ${r.error}`);
      const clone = r.ids[0];
      assert.notEqual(sha256(path.join(profileDir(app, clone), "fingerprint.json")), sha256(path.join(profileDir(app, src.id), "fingerprint.json")), "the clone kept the old fingerprint");
      assert.ok(filesUnder(dataDir(clone)).length > 5, "the clone got no browser data");
      await withProfile(app, clone, async ({ page }) => {
        assert.deepEqual(await seenAll(page), all(src.token), "the clone's browser does not have the original's data");
      });
      const bare = await app.invoke("profiles_clone", { input: { id: src.id, count: 1, namePattern: "{name} bare", copyData: false, newFingerprint: true } });
      await withProfile(app, bare.ids[0], async ({ page }) => {
        assert.deepEqual(await seenAll(page), none, "a clone without data has the original's data");
      });
      // The original is untouched.
      await withProfile(app, src.id, async ({ page }) => {
        assert.deepEqual(await seenAll(page), all(src.token));
      });
    });
  }
});

describe("temporary profile: data in RAM, gone after closing (item 31)", { timeout: 600_000 }, () => {
  for (const engine of ENGINES) {
    it(`${engine}: runs from /dev/shm, writes nothing to the profile folder and starts empty again`, async () => {
      const id = await create({ engine, name: `Temp ${engine}`, ephemeral: true });
      const token = newToken();
      const shmRoot = path.join("/dev/shm", `camou-manager-${os.userInfo().uid}`);
      const mine = () => (fs.existsSync(shmRoot) ? fs.readdirSync(shmRoot).filter((n) => n.startsWith(`${id.slice(0, 8)}-`)) : []);
      await withProfile(app, id, async ({ page }) => {
        assert.equal(mine().length, 1, `no folder for the profile in ${shmRoot}`);
        await storeAll(page, token);
        assert.deepEqual(await seenAll(page), all(token));
      });
      assert.deepEqual(mine(), [], "the RAM folder is left after closing");
      assert.deepEqual(filesContaining(profileDir(app, id), token), [], "a temporary profile wrote page data to disk");
      assert.ok(!fs.existsSync(dataDir(id)) || filesUnder(dataDir(id)).length === 0, "a temporary profile has a data folder on disk");
      await withProfile(app, id, async ({ page }) => {
        assert.deepEqual(await seenAll(page), none, "a temporary profile kept data from its last run");
      });
    });
  }
});

describe("clear on close, per kind of data (item 31)", { timeout: 900_000 }, () => {
  for (const engine of ENGINES) {
    it(`${engine}: cookies and history cleared, site storage kept`, async () => {
      const id = await create({ engine, name: `Clear A ${engine}`, clearOnClose: { cookies: true, history: true, cache: false, siteData: false, sessions: false, downloads: false } });
      const token = newToken();
      const iconRequests = () => web.requests.filter((q) => q.url === "/fav.png").length;
      const icons0 = iconRequests();
      await withProfile(app, id, async ({ page }) => {
        await storeAll(page, token);
        await page.goto(`${web.url}/iconpage?t=${token}`);
        await waitUntil(() => iconRequests() > icons0, "the page's icon to load", 15_000);
        await page.goto(`${web.url}/visited-${token}`);
      });
      const dir = dataDir(id);
      // What a visit leaves elsewhere: checked last, after the main checks.
      const traces = [];
      if (engine === "camouwolf") {
        for (const f of ["Default/Cookies", "Default/History", "Default/Visited Links"]) assert.ok(!fs.existsSync(path.join(dir, f)), `${f} is still there`);
        const fav = path.join(dir, "Default", "Favicons");
        if (fs.existsSync(fav)) {
          const rows = sqlite(fav, "SELECT page_url FROM icon_mapping").filter((r) => r.page_url.includes(token));
          if (rows.length) traces.push(`Default/Favicons still maps the visited pages: ${JSON.stringify(rows)}`);
        }
      } else {
        assert.ok(!fs.existsSync(path.join(dir, "cookies.sqlite")), "cookies.sqlite is still there");
        assert.deepEqual(places(id, "SELECT url FROM moz_places WHERE url LIKE ?", `%${token}%`), [], "places.sqlite still lists the visited pages");
        assert.equal(places(id, "SELECT COUNT(*) AS n FROM moz_historyvisits")[0].n, 0, "places.sqlite still has visits");
        const origins = places(id, "SELECT prefix || host AS origin FROM moz_origins WHERE host LIKE ?", `%:${web.port}`);
        if (origins.length) traces.push(`places.sqlite moz_origins still lists the visited site ${JSON.stringify(origins.map((o) => o.origin))}`);
        const fav = path.join(dir, "favicons.sqlite");
        if (fs.existsSync(fav)) {
          const rows = sqlite(fav, "SELECT page_url FROM moz_pages_w_icons WHERE page_url LIKE ?", `%${token}%`);
          if (rows.length) traces.push(`favicons.sqlite still lists the visited page ${JSON.stringify(rows.map((r) => r.page_url))}`);
        }
      }
      const hist = await app.invoke("profiles_history", { id, limit: 20 });
      assert.ok(hist.some((h) => h.kind === "data_cleared" && h.detail.onClose), "no “data_cleared” entry for the close");
      await withProfile(app, id, async ({ page }) => {
        assert.deepEqual(await seenAll(page), { srv: null, cookie: null, local: token, idb: token }, "cookies should be gone and site storage kept");
      });
      assert.deepEqual(traces, [], `${engine}: clearing history on close leaves the visited addresses on disk: ${traces.join("; ")}`);
    });

    it(`${engine}: site storage, cache, sessions and downloads cleared, cookies kept`, async () => {
      const id = await create({ engine, name: `Clear B ${engine}`, clearOnClose: { cookies: false, history: false, cache: true, siteData: true, sessions: true, downloads: true } });
      const token = newToken();
      await withProfile(app, id, async ({ page }) => {
        await storeAll(page, token);
      });
      const downloads = path.join(profileDir(app, id), "downloads");
      fs.mkdirSync(downloads, { recursive: true });
      fs.writeFileSync(path.join(downloads, "file.txt"), token);
      await withProfile(app, id, async ({ page }) => {
        assert.deepEqual(await seenAll(page), { srv: token, cookie: token, local: null, idb: null }, "site storage should be gone and cookies kept");
        await page.goto(`${web.url}/tab-${token}`);
      });
      const dir = dataDir(id);
      const left =
        engine === "camouwolf"
          ? ["Default/Local Storage", "Default/IndexedDB", "Default/Session Storage", "Default/Cache", "Default/Code Cache", "Default/Sessions", "Default/Sessions_Encrypted"]
          : ["storage", "webappsstore.sqlite", "cache2", "sessionstore.jsonlz4", "sessionstore-backups"];
      const remaining = left.filter((f) => fs.existsSync(path.join(dir, f)));
      assert.deepEqual(fs.readdirSync(downloads), [], "the downloads were not cleared");
      assert.deepEqual(remaining, [], `${engine}: left after clearing site data, cache and sessions: ${remaining.map((f) => `${f} (${filesUnder(path.join(dir, f)).length || 1} files)`).join(", ")}`);
    });
  }
});

describe("a group's shared bookmarks in the browser (item 32)", { timeout: 900_000 }, () => {
  let group;
  const marks = () => [
    { id: "", title: "Alpha", url: `${web.url}/alpha`, folder: "" },
    { id: "", title: "Deep", url: `${web.url}/deep`, folder: "Sub/Inner" },
  ];
  before(async () => {
    group = await app.invoke("groups_save", { input: { name: "Team marks" } });
    await app.invoke("groups_set_bookmarks", { id: group.id, bookmarks: marks() });
  });

  it("camouwolf: the group's folder is on the bookmarks bar, follows the group's edits, and leaves with the profile", async () => {
    const id = await create({ engine: "camouwolf", name: "Marks wolf", groupId: group.id });
    const mine = `${web.url}/mine`;
    await withProfile(app, id, async ({ page }) => {
      const bar = wolfBar(await wolfTree(page));
      const folder = bar.children.find((c) => c.title === "Team marks" && !c.url);
      assert.ok(folder, `no “Team marks” folder on the bookmarks bar: ${JSON.stringify(bar.children.map((c) => c.title))}`);
      assert.deepEqual(wolfFolderItems(folder), [`Alpha ${web.url}/alpha`, `Sub/Inner/Deep ${web.url}/deep`]);
      // The person's own bookmark, next to it.
      await page.evaluate((url) => new Promise((r) => chrome.bookmarks.create({ parentId: "1", title: "Mine", url }, r)), mine);
    });

    await app.invoke("groups_save", { input: { id: group.id, name: "Team marks v2" } });
    await app.invoke("groups_set_bookmarks", { id: group.id, bookmarks: [marks()[1], { id: "", title: "Gamma", url: `${web.url}/gamma`, folder: "" }] });
    await withProfile(app, id, async ({ page }) => {
      const bar = wolfBar(await wolfTree(page));
      const titles = bar.children.map((c) => c.title);
      const folder = bar.children.find((c) => c.title === "Team marks v2" && !c.url);
      assert.ok(folder, `the renamed group's folder is not on the bar after the group changed: ${JSON.stringify(titles)}`);
      assert.ok(!bar.children.some((c) => c.title === "Team marks"), `the old folder name is still on the bar: ${JSON.stringify(titles)}`);
      assert.deepEqual(wolfFolderItems(folder), [`Gamma ${web.url}/gamma`, `Sub/Inner/Deep ${web.url}/deep`], "the browser shows the group's old bookmarks");
      assert.ok(bar.children.some((c) => c.title === "Mine" && c.url === mine), "the person's own bookmark is gone");
    });

    await app.invoke("profiles_update", { id, patch: { groupId: null } });
    await withProfile(app, id, async ({ page }) => {
      const bar = wolfBar(await wolfTree(page));
      const titles = bar.children.map((c) => c.title);
      assert.ok(!bar.children.some((c) => !c.url && c.title.startsWith("Team marks")), `the group's folder stayed after the profile left the group: ${JSON.stringify(titles)}`);
      assert.ok(bar.children.some((c) => c.title === "Mine"), "the person's own bookmark is gone");
    });
  });

  it("camoucat: the group's folder is on the bookmarks toolbar in places.sqlite, used by Firefox, and follows the group", async () => {
    await app.invoke("groups_save", { input: { id: group.id, name: "Team marks" } });
    await app.invoke("groups_set_bookmarks", { id: group.id, bookmarks: marks() });
    const id = await create({ engine: "camoucat", name: "Marks cat", groupId: group.id });
    await withProfile(app, id, async ({ page }) => {
      await page.goto(`${web.url}/alpha`);
    });
    assert.ok(!fs.existsSync(path.join(dataDir(id), "places.sqlite.corrupt")), "Firefox found places.sqlite corrupt");
    const f = catGroupFolder(id);
    assert.ok(f, "no group folder in places.sqlite");
    assert.deepEqual(f, { title: "Team marks", onToolbar: true, items: [`Alpha ${web.url}/alpha`, `Sub/Inner/Deep ${web.url}/deep`] });
    // Firefox counted the visit on the bookmark's own place: it reads the rows as its own.
    const alpha = places(id, "SELECT p.visit_count AS visits FROM moz_bookmarks b JOIN moz_places p ON p.id = b.fk WHERE b.title = 'Alpha'");
    assert.ok(alpha[0]?.visits >= 1, `Firefox did not use the bookmark's place for the visit: ${JSON.stringify(alpha)}`);
    assert.equal(places(id, "SELECT COUNT(*) AS n FROM moz_places WHERE url = ?", `${web.url}/alpha`)[0].n, 1, "Firefox made a second place for the bookmarked page");

    await app.invoke("groups_save", { input: { id: group.id, name: "Team marks v2" } });
    await app.invoke("groups_set_bookmarks", { id: group.id, bookmarks: [marks()[1], { id: "", title: "Gamma", url: `${web.url}/gamma`, folder: "" }] });
    await withProfile(app, id, async () => {});
    assert.deepEqual(catGroupFolder(id), { title: "Team marks v2", onToolbar: true, items: [`Gamma ${web.url}/gamma`, `Sub/Inner/Deep ${web.url}/deep`] });

    await app.invoke("profiles_update", { id, patch: { groupId: null } });
    await withProfile(app, id, async () => {});
    assert.equal(catGroupFolder(id), null, "the group's folder stayed after the profile left the group");
  });
});

describe("switching engines carries cookies and bookmarks (item 18b)", { timeout: 900_000 }, () => {
  it("camoucat → camouwolf → camoucat keeps the site's cookies; a Camouwolf bookmark reaches Camoucat", async () => {
    const id = await create({ engine: "camoucat", name: "Switch with data" });
    const token = newToken();
    await withProfile(app, id, async ({ page }) => {
      await storeAll(page, token);
    });
    let r = await app.invoke("profiles_switch_engine", { ids: [id], engine: "camouwolf", version: null });
    assert.deepEqual(r.updated, [id], JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(profileDir(app, id), "data.camoucat")), "the Camoucat data was not set aside");
    const carried = (await app.invoke("profiles_history", { id, limit: 10 })).find((h) => h.kind === "carried");
    assert.ok(carried?.detail.cookies >= 2, `cookies were not carried: ${JSON.stringify(carried)}`);
    const mark = `${web.url}/wolf-mark-${token}`;
    await withProfile(app, id, async ({ page, browser }) => {
      assert.match(browser.version(), /^\d+\./);
      const seen = await seenAll(page);
      assert.deepEqual([seen.srv, seen.cookie], [token, token], "the cookies did not reach Camouwolf");
      await page.goto("chrome://bookmarks");
      await page.evaluate((url) => new Promise((res) => chrome.bookmarks.create({ parentId: "1", title: "Wolf mark", url }, res)), mark);
    });
    r = await app.invoke("profiles_switch_engine", { ids: [id], engine: "camoucat", version: null });
    assert.deepEqual(r.updated, [id], JSON.stringify(r));
    await withProfile(app, id, async ({ page }) => {
      const seen = await seenAll(page);
      assert.deepEqual([seen.srv, seen.cookie], [token, token], "the cookies did not come back to Camoucat");
    });
    const got = places(id, "SELECT b.title FROM moz_bookmarks b JOIN moz_places p ON p.id = b.fk WHERE p.url = ?", mark);
    assert.deepEqual(got.map((x) => x.title), ["Wolf mark"], "the bookmark made in Camouwolf did not reach Camoucat");
  });
});

describe("edits reach the browser; a running profile is protected", { timeout: 600_000 }, () => {
  it("a fingerprint override cleared in the edit form stops applying (item 21)", async () => {
    const id = await create({ engine: "camoucat", name: "Override", fingerprintOptions: { overrides: { "navigator.hardwareConcurrency": 3 } } });
    await withProfile(app, id, async ({ page }) => {
      await page.goto(`${web.url}/o`);
      assert.equal(await page.evaluate(() => navigator.hardwareConcurrency), 3, "the override does not apply");
    });
    // The form's “clear” on an override field: FingerprintFields setOverride(key, undefined)
    // deletes the key, and the form saves its whole fingerprintOptions.
    const p = await view(id);
    const { "navigator.hardwareConcurrency": _gone, ...rest } = p.fingerprintOptions.overrides;
    const saved = await app.invoke("profiles_update", { id, patch: { fingerprintOptions: { ...p.fingerprintOptions, overrides: rest } } });
    await withProfile(app, id, async ({ page }) => {
      await page.goto(`${web.url}/o`);
      const cores = await page.evaluate(() => navigator.hardwareConcurrency);
      assert.ok(
        !("navigator.hardwareConcurrency" in (saved.fingerprintOptions.overrides ?? {})) && cores !== 3,
        `the cleared override is still saved (${JSON.stringify(saved.fingerprintOptions.overrides)}) and the browser still reports ${cores} cores`,
      );
    });
  });

  it("clearing cookies now on an encrypted profile clears them and leaves it encrypted (items 29, 31)", async () => {
    const r = await app.invoke("profiles_create", { input: { settings: { engine: "camouwolf", name: "Clear sealed" }, count: 1, password: "clear-pass-1", passwordHint: "", encryptData: true } });
    const id = r.ids[0];
    const token = newToken();
    await withProfile(app, id, async ({ page }) => {
      await storeAll(page, token);
    });
    assert.ok(fs.existsSync(path.join(profileDir(app, id), "data.sealed")), "not encrypted after closing");
    const res = await app.invoke("profiles_clear_data", { id, kinds: ["cookies"] });
    assert.ok(res.removed >= 1, `nothing was removed: ${JSON.stringify(res)}`);
    assert.ok(fs.existsSync(path.join(profileDir(app, id), "data.sealed")) && !fs.existsSync(dataDir(id)), "the data was left decrypted after clearing");
    await withProfile(app, id, async ({ page }) => {
      assert.deepEqual(await seenAll(page), { srv: null, cookie: null, local: token, idb: token }, "only the cookies should be gone");
    });
  });

  it("a running profile is not trashed or deleted", async () => {
    const id = await create({ engine: "camoucat", name: "Busy" });
    await withProfile(app, id, async () => {
      const t = await app.invoke("profiles_trash", { ids: [id] });
      assert.deepEqual([t.updated, t.skipped], [[], [id]], "a running profile went to the trash");
      const d = await app.invoke("profiles_delete", { ids: [id] });
      assert.deepEqual([d.updated, d.skipped], [[], [id]], "a running profile was deleted");
      assert.equal((await view(id)).deletedAt, null);
    });
  });
});

describe("after an app restart", { timeout: 600_000 }, () => {
  it("both engines' profiles still have their pages' data", async () => {
    await restart(app);
    for (const engine of ENGINES) {
      const m = persisted[engine];
      if (!m) continue;
      await withProfile(app, m.id, async ({ page }) => {
        assert.deepEqual(await seenAll(page), all(m.token), `${engine}: data lost after an app restart`);
      });
    }
  });
});
