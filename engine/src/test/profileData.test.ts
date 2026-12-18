import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";

// The module reads its data folder when it loads, so set it first.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-profiledata-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
const pd = await import("../profileData.js");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function put(file: string, bytes = 100) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes, 1));
}

describe("profileData (Chromium)", () => {
  const dir = path.join(dataDir, "profiles", "a", "data");
  put(path.join(dir, "Default", "Cookies"), 500);
  put(path.join(dir, "Default", "Network", "Cookies"), 300);
  put(path.join(dir, "Profile 1", "Cookies"), 200);
  put(path.join(dir, "Default", "Preferences"), 50);
  put(path.join(dir, "Default", "Cache", "Cache_Data", "f_000001"), 1000);
  put(path.join(dir, "Local State"), 20);
  const downloads = path.join(dataDir, "profiles", "a", "downloads");
  put(path.join(downloads, "file.zip"), 700);

  it("measures each kind", () => {
    const u = pd.usage({ engine: "camouwolf", dir, downloadsDir: downloads });
    assert.equal(u.cookies, 1000);
    assert.equal(u.cache, 1000);
    assert.equal(u.downloads, 700);
    assert.ok(u.total >= 2070);
  });

  it("clears only the kinds asked for, in every profile folder", () => {
    const r = pd.clear({ engine: "camouwolf", dir, downloadsDir: downloads, kinds: ["cookies", "downloads", "bogus"] });
    assert.deepEqual(r.kinds, ["cookies", "downloads"]);
    assert.equal(r.freed, 1700);
    assert.ok(!fs.existsSync(path.join(dir, "Default", "Cookies")));
    assert.ok(!fs.existsSync(path.join(dir, "Default", "Network", "Cookies")));
    assert.ok(!fs.existsSync(path.join(dir, "Profile 1", "Cookies")));
    assert.ok(!fs.existsSync(path.join(downloads, "file.zip")));
    assert.ok(fs.existsSync(downloads), "the downloads folder itself stays");
    assert.ok(fs.existsSync(path.join(dir, "Default", "Preferences")));
    assert.ok(fs.existsSync(path.join(dir, "Default", "Cache", "Cache_Data", "f_000001")));
    assert.ok(fs.existsSync(path.join(dir, "Local State")));
  });

  it("refuses folders outside the data folder", () => {
    assert.throws(() => pd.clear({ engine: "camouwolf", dir: os.tmpdir(), kinds: ["cookies"] }), /outside the data folder/);
    assert.throws(() => pd.clear({ engine: "camouwolf", dir: path.join(dataDir, "..", "x"), kinds: ["cookies"] }), /outside the data folder/);
    assert.throws(() => pd.clear({ engine: "camouwolf", dir: "relative/path", kinds: ["cookies"] }), /absolute path/);
    assert.throws(() => pd.clear({ engine: "chrome", dir, kinds: ["cookies"] }), /unknown engine/);
  });
});

describe("profileData (Firefox)", () => {
  const dir = path.join(dataDir, "profiles", "b", "data");
  fs.mkdirSync(dir, { recursive: true });
  put(path.join(dir, "cookies.sqlite"), 400);
  put(path.join(dir, "prefs.js"), 30);
  const db = new DatabaseSync(path.join(dir, "places.sqlite"));
  db.exec(`
    CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, visit_count INTEGER, last_visit_date INTEGER, frecency INTEGER);
    CREATE TABLE moz_historyvisits (id INTEGER PRIMARY KEY, place_id INTEGER);
    CREATE TABLE moz_inputhistory (place_id INTEGER, input TEXT);
    CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, fk INTEGER, title TEXT);
    INSERT INTO moz_places VALUES (1, 'https://kept.example/', 5, 1, 100), (2, 'https://gone.example/', 3, 1, 50);
    INSERT INTO moz_historyvisits (place_id) VALUES (1), (1), (2);
    INSERT INTO moz_inputhistory VALUES (2, 'go');
    INSERT INTO moz_bookmarks (fk, title) VALUES (1, 'Kept'), (NULL, 'Folder');
  `);
  db.close();

  it("clears history but keeps bookmarked pages", () => {
    pd.clear({ engine: "camoucat", dir, kinds: ["history", "cookies"] });
    const check = new DatabaseSync(path.join(dir, "places.sqlite"));
    const places = check.prepare("SELECT url, visit_count FROM moz_places").all();
    const visits = check.prepare("SELECT COUNT(*) AS n FROM moz_historyvisits").get() as { n: number };
    const bookmarks = check.prepare("SELECT COUNT(*) AS n FROM moz_bookmarks").get() as { n: number };
    check.close();
    assert.deepEqual(places.map((p) => ({ ...p })), [{ url: "https://kept.example/", visit_count: 0 }]);
    assert.equal(visits.n, 0);
    assert.equal(bookmarks.n, 2);
    assert.ok(!fs.existsSync(path.join(dir, "cookies.sqlite")));
    assert.ok(fs.existsSync(path.join(dir, "prefs.js")));
  });
});
