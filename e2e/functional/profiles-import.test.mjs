// PLAN item 34: new profiles from browser profile folders on this machine
// (Firefox, Chromium) with their cookies and bookmarks, and from profile
// lists other tools export (CSV, TSV, TXT, JSON). The "browsers on this
// machine" are synthetic: folders made inside the sandbox's own HOME from
// real Camoucat (Firefox) and Camouwolf (Chromium) runs. The user's real
// browser profiles are never read.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { webServer } from "./harness.mjs";
import { profileDir, start, waitUntil, withProfile } from "./profiles-lib.mjs";

let app;
let web;

before(async () => {
  app = await start({ name: "profiles-import", settings: { language: "en" } });
  web = await webServer({
    "/set": (req, res) => {
      const q = new URL(req.url, "http://x").searchParams;
      res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": `${q.get("n")}=${q.get("v")}; Max-Age=864000; Path=/` });
      res.end("<!doctype html><title>set</title>");
    },
  });
});

after(async () => {
  await web?.close();
  await app?.stop();
});

const view = async (id) => (await app.invoke("profiles_list")).find((p) => p.id === id);
const newToken = () => `t${crypto.randomBytes(6).toString("hex")}`;
async function create(settings) {
  const r = await app.invoke("profiles_create", { input: { settings, count: 1 } });
  assert.equal(r.ids.length, 1, `create failed: ${r.error}`);
  return r.ids[0];
}

/** The cookies the server is sent by a profile's browser. */
async function cookiesSent(page) {
  const marker = `/check-${newToken()}`;
  await page.goto(`${web.url}${marker}`);
  const header = web.requests.find((q) => q.url === marker)?.headers.cookie ?? "";
  return Object.fromEntries(header.split("; ").filter(Boolean).map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)]));
}

/** Bookmarks as "title url" a running Camouwolf has (chrome://bookmarks). */
async function wolfMarks(page) {
  await page.goto("chrome://bookmarks");
  const tree = await page.evaluate(() => new Promise((r) => chrome.bookmarks.getTree(r)));
  const out = [];
  const walk = (n) => {
    if (n.url) out.push(`${n.title} ${n.url}`);
    (n.children ?? []).forEach(walk);
  };
  walk(tree[0]);
  return out;
}

/** Bookmarks as "title url" in a closed Camoucat profile's places.sqlite. */
function catMarks(dataDir) {
  const tmp = fs.mkdtempSync(path.join(app.work, "places-"));
  try {
    for (const f of ["places.sqlite", "places.sqlite-wal"]) if (fs.existsSync(path.join(dataDir, f))) fs.copyFileSync(path.join(dataDir, f), path.join(tmp, f));
    const db = new DatabaseSync(path.join(tmp, "places.sqlite"));
    try {
      return db.prepare("SELECT b.title, p.url FROM moz_bookmarks b JOIN moz_places p ON p.id = b.fk").all().map((r) => `${r.title} ${r.url}`);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function copyDir(from, to) {
  fs.cpSync(from, to, { recursive: true, filter: (src) => !/[/\\](lock|\.parentlock|SingletonLock|SingletonSocket|SingletonCookie)$/.test(src) });
}

describe("import from browser profiles on this machine (item 34)", { timeout: 1_200_000 }, () => {
  const ff = { cookie: newToken(), mark: null };
  const cr = { cookie: newToken(), mark: null };
  let sources;

  it("finds no browsers in an empty home, so nothing outside the sandbox is read", async () => {
    const found = await app.invoke("profiles_import_sources");
    assert.deepEqual(found, [], `browsers found in a fresh sandbox: ${JSON.stringify(found.map((s) => s.dir))}`);
  });

  it("finds a Firefox and a Chromium profile once their folders exist", async () => {
    // Firefox: a real Camoucat profile folder after a run, its group folder turned into the person's own.
    const group = await app.invoke("groups_save", { input: { name: "Source marks" } });
    ff.mark = { title: "FF mark", url: `${web.url}/ff-mark` };
    await app.invoke("groups_set_bookmarks", { id: group.id, bookmarks: [{ id: "", title: ff.mark.title, url: ff.mark.url, folder: "" }] });
    const cat = await create({ engine: "camoucat", name: "Firefox source", groupId: group.id });
    await withProfile(app, cat, async ({ page }) => {
      await page.goto(`${web.url}/set?n=ffck&v=${ff.cookie}`);
    });
    const ffRoot = path.join(app.home, ".mozilla", "firefox");
    const ffDir = path.join(ffRoot, "abcd1234.default-release");
    copyDir(path.join(profileDir(app, cat), "data"), ffDir);
    const db = new DatabaseSync(path.join(ffDir, "places.sqlite"));
    db.exec("UPDATE moz_bookmarks SET guid = 'userFolder01', title = 'My links' WHERE guid = 'camou_group0'");
    db.close();
    fs.writeFileSync(path.join(ffRoot, "profiles.ini"), "[General]\nStartWithLastProfile=1\n\n[Profile0]\nName=default-release\nIsRelative=1\nPath=abcd1234.default-release\nDefault=1\n");

    // Chromium: a real Camouwolf user data folder with a cookie and the person's bookmark.
    const wolf = await create({ engine: "camouwolf", name: "Chromium source" });
    cr.mark = { title: "CR mark", url: `${web.url}/cr-mark` };
    await withProfile(app, wolf, async ({ page }) => {
      await page.goto(`${web.url}/set?n=crck&v=${cr.cookie}`);
      await page.goto("chrome://bookmarks");
      await page.evaluate((m) => new Promise((r) => chrome.bookmarks.create({ parentId: "1", title: m.title, url: m.url }, r)), cr.mark);
    });
    copyDir(path.join(profileDir(app, wolf), "data"), path.join(app.home, ".config", "chromium"));

    sources = await app.invoke("profiles_import_sources");
    for (const s of sources) assert.ok(s.dir.startsWith(app.home), `a source outside the sandbox: ${s.dir}`);
    const firefox = sources.find((s) => s.browser === "firefox");
    const chromium = sources.find((s) => s.browser === "chromium");
    assert.ok(firefox && chromium, `sources: ${JSON.stringify(sources)}`);
    assert.deepEqual([firefox.name, firefox.cookies, firefox.bookmarks], ["default-release", true, true]);
    assert.deepEqual([chromium.profile, chromium.cookies, chromium.bookmarks], ["Default", true, true]);
  });

  for (const [from, engine] of [
    ["firefox", "auto"],
    ["chromium", "auto"],
    ["firefox", "camouwolf"],
    ["chromium", "camoucat"],
  ]) {
    it(`${from} → ${engine === "auto" ? "its own engine" : engine}: the new profile opens with the source's cookies and bookmarks`, async () => {
      const src = sources?.find((s) => s.browser === from);
      assert.ok(src, "no source");
      const want = from === "firefox" ? { name: "ffck", value: ff.cookie, mark: ff.mark } : { name: "crck", value: cr.cookie, mark: cr.mark };
      const r = await app.invoke("profiles_import_browsers", { input: { keys: [src.key], engine, cookies: true, bookmarks: true, groupId: null, tags: ["imported"] } });
      const res = r.results[0];
      assert.ok(res.id, `import failed: ${JSON.stringify(res)}`);
      assert.ok(res.cookies >= 1 && res.bookmarks >= 1, `nothing read from the source: ${JSON.stringify(res)}`);
      const p = await view(res.id);
      const expected = engine !== "auto" ? engine : from === "firefox" ? "camoucat" : "camouwolf";
      assert.equal(p.engine, expected);
      assert.equal(p.name, `${from === "firefox" ? "Firefox" : "Chromium"} – ${src.name}`);
      assert.deepEqual(p.tags, ["imported"]);
      await withProfile(app, res.id, async ({ page }) => {
        const sent = await cookiesSent(page);
        assert.equal(sent[want.name], want.value, `the source's cookie did not arrive: ${JSON.stringify(sent)}`);
        if (expected === "camouwolf") assert.ok((await wolfMarks(page)).includes(`${want.mark.title} ${want.mark.url}`), "the source's bookmark is not in the browser");
      });
      if (expected === "camoucat") assert.ok(catMarks(path.join(profileDir(app, res.id), "data")).includes(`${want.mark.title} ${want.mark.url}`), "the source's bookmark is not in places.sqlite");
      assert.ok(!fs.existsSync(path.join(profileDir(app, res.id), "data", "camou-import.json")), "the import file was not used up");
      // The cookie stays after the import file is gone.
      await withProfile(app, res.id, async ({ page }) => {
        assert.equal((await cookiesSent(page))[want.name], want.value, "the imported cookie is gone on the second launch");
      });
    });
  }
});

describe("import from other tools' profile lists (item 34)", { timeout: 900_000 }, () => {
  const token = newToken();
  const firefoxUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0";
  const chromeMacUa = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  const write = (name, text) => {
    const f = path.join(app.work, name);
    fs.writeFileSync(f, text);
    return f;
  };
  const csvField = (s) => `"${String(s).replace(/"/g, '""')}"`;

  it("CSV: previews rows, imports good ones with group, tags, notes, start page, engine and OS; a row whose proxy cannot be read is skipped", async () => {
    const cookies = JSON.stringify([{ name: "imp", value: token, domain: "127.0.0.1", path: "/", expirationDate: Math.floor(Date.now() / 1000) + 86400 }]);
    const file = write(
      "tool-export.csv",
      [
        "Name,Proxy,Notes,Tags,Group,User Agent,URLs,Cookies",
        ["CSV cat", "", "note one", "a;b", "Imported group", firefoxUa, `${web.url}/start-csv`, cookies].map(csvField).join(","),
        ["CSV socks", "socks5://u1:p1@10.1.1.1:1080", "", "", "Imported group", chromeMacUa, "", ""].map(csvField).join(","),
        ["CSV broken", "this is not a proxy", "", "", "", "", "", ""].map(csvField).join(","),
      ].join("\n"),
    );
    const pre = await app.invoke("profiles_preview_import_file", { path: file });
    assert.equal(pre.total, 3);
    assert.deepEqual(
      pre.rows.map((r) => [r.row, r.name, r.proxy, r.cookies, r.group, r.tags, r.os, r.engine, r.problems]),
      [
        [2, "CSV cat", null, 1, "Imported group", ["a", "b"], "windows", "camoucat", []],
        [3, "CSV socks", "socks5://10.1.1.1:1080", 0, "Imported group", [], "macos", "camouwolf", []],
        [4, "CSV broken", null, 0, "", [], "", "camouwolf", ["proxy"]],
      ],
    );
    const r = await app.invoke("profiles_import_file", { input: { path: file, engine: "auto", groupId: null, tags: ["from-csv"] } });
    assert.equal(r.ids.length, 2, JSON.stringify(r));
    assert.deepEqual(r.failed, [{ row: 4, error: "proxy" }]);
    const [cat, socks] = await Promise.all(r.ids.map(view));
    const groups = (await app.invoke("library_get")).groups.filter((g) => g.name === "Imported group");
    assert.equal(groups.length, 1, "the group named in the file was made more than once");
    assert.deepEqual([cat.name, cat.engine, cat.os, cat.groupId, cat.tags, cat.notes, cat.startUrls], ["CSV cat", "camoucat", "windows", groups[0].id, ["from-csv", "a", "b"], "note one", [`${web.url}/start-csv`]]);
    assert.equal(cat.fingerprint.os, "windows");
    // Camouwolf draws macOS only where it can claim it; otherwise the app picks an OS it can (by design).
    const targets = await app.invoke("fingerprint_os_targets");
    assert.equal(socks.os, targets.camouwolf.includes("macos") ? "macos" : socks.fingerprint.os, "the OS from the user agent was not used");
    assert.deepEqual([socks.engine, socks.proxy.kind, socks.proxy.host, socks.proxy.port, socks.proxy.username, socks.proxy.password], ["camouwolf", "socks5", "10.1.1.1", 1080, "u1", "p1"]);
    await withProfile(app, cat.id, async ({ page }) => {
      await waitUntil(() => web.requests.some((q) => q.url === "/start-csv"), "the start page from the file to open", 20_000);
      assert.equal((await cookiesSent(page)).imp, token, "the cookie from the file did not arrive");
    });
  });

  it("TSV with separate proxy columns, JSON with a nested proxy, and a pipe-separated TXT", async () => {
    const tsv = write("list.tsv", "Profile Name\tProxy Type\tProxy Host\tProxy Port\tProxy User\tProxy Password\tOS\nTSV one\tsocks5\t10.3.3.3\t1085\ttu\ttp\tWindows 10\n");
    const json = write(
      "list.json",
      JSON.stringify({ data: [{ name: "JSON one", proxy: { type: "http", host: "10.2.2.2", port: 3128, username: "ju", password: "jp" }, tags: ["x", "y"], remark: "json note", userAgent: firefoxUa }] }),
    );
    const txt = write("list.txt", "name|proxy|tags\nTXT one|10.4.4.4:8080:xu:xp|t1,t2\n");
    const got = {};
    for (const f of [tsv, json, txt]) {
      const r = await app.invoke("profiles_import_file", { input: { path: f, engine: "auto", groupId: null, tags: [] } });
      assert.equal(r.ids.length, 1, `${path.basename(f)}: ${JSON.stringify(r)}`);
      got[path.extname(f)] = await view(r.ids[0]);
    }
    const px = (p) => [p.proxy.kind, p.proxy.host, p.proxy.port, p.proxy.username, p.proxy.password];
    assert.deepEqual([got[".tsv"].name, got[".tsv"].os, ...px(got[".tsv"])], ["TSV one", "windows", "socks5", "10.3.3.3", 1085, "tu", "tp"]);
    assert.deepEqual([got[".json"].name, got[".json"].engine, got[".json"].notes, got[".json"].tags, ...px(got[".json"])], ["JSON one", "camoucat", "json note", ["x", "y"], "http", "10.2.2.2", 3128, "ju", "jp"]);
    assert.deepEqual([got[".txt"].name, got[".txt"].tags, ...px(got[".txt"])], ["TXT one", ["t1", "t2"], "http", "10.4.4.4", 8080, "xu", "xp"]);
  });
});
