import assert from "node:assert/strict";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-transfer-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
const bm = await import("../bookmarks.js");
const tr = await import("../transfer.js");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

describe("bookmarks", () => {
  it("hashes URLs as Firefox does (values from a real places.sqlite)", () => {
    assert.equal(bm.urlHash("https://example.com/"), 47357371248711);
    assert.equal(bm.urlHash("https://en.wikipedia.org/wiki/Main_Page"), 47359216927712);
    assert.equal(bm.urlHash("https://www.iana.org/help/example-domains"), 47356908013148);
  });

  it("cleans the app's list", () => {
    const marks = bm.marksOf([
      { title: "A", url: "https://a.example/", folder: "x / y" },
      { title: "", url: "example.org" }, // not a URL
      { title: "B", url: "javascript:alert(1)" },
      { url: "https://b.example" },
    ]);
    assert.deepEqual(
      marks.map((m) => [m.title, m.url, m.folders.join("/")]),
      [
        ["A", "https://a.example/", "x/y"],
        ["B", "javascript:alert(1)", ""],
        ["https://b.example/", "https://b.example/", ""],
      ],
    );
  });

  it("keeps the group's folder in Chromium's file and the user's own bookmarks", () => {
    const dir = fs.mkdtempSync(path.join(dataDir, "wolf-"));
    bm.add("camouwolf", dir, bm.marksOf([{ title: "Mine", url: "https://mine.example/" }]));
    const marks = bm.marksOf([{ title: "One", url: "https://one.example/", folder: "Sub" }]);
    bm.syncManaged("camouwolf", dir, { name: "Group", marks });
    bm.syncManaged("camouwolf", dir, { name: "Group 2", marks });
    const file = JSON.parse(fs.readFileSync(path.join(dir, "Default", "Bookmarks"), "utf8"));
    const bar = file.roots.bookmark_bar.children;
    assert.equal(bar.length, 2);
    assert.equal(bar[0].name, "Group 2");
    assert.equal(bar[0].children[0].children[0].url, "https://one.example/");
    assert.equal(file.checksum, bm.wolfChecksum(file));
    // The group's folder is not read back as the profile's own.
    assert.deepEqual(bm.read("camouwolf", dir).map((m) => m.url), ["https://mine.example/"]);
    bm.syncManaged("camouwolf", dir, null);
    const after = JSON.parse(fs.readFileSync(path.join(dir, "Default", "Bookmarks"), "utf8"));
    assert.equal(after.roots.bookmark_bar.children.length, 1);
  });
});

describe("cookies", () => {
  it("parses JSON from cookie extensions", () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const list = tr.parseCookies(
      JSON.stringify([
        { domain: ".a.example", name: "s", value: "1", path: "/", expirationDate: future, sameSite: "no_restriction", secure: true, httpOnly: true },
        { domain: "b.example", name: "t", value: "2", session: true },
        { domain: "c.example", name: "old", value: "3", expirationDate: 1000 }, // expired
      ]),
    );
    assert.equal(list.length, 2);
    assert.equal(list[0].sameSite, "None");
    assert.equal(list[0].expires, future);
    assert.equal(list[1].expires, -1);
  });

  it("parses Netscape cookies.txt", () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const list = tr.parseCookies(`# Netscape HTTP Cookie File\n.a.example\tTRUE\t/\tTRUE\t${future}\tsid\tabc\n#HttpOnly_b.example\tFALSE\t/x\tFALSE\t0\tk\tv\twith tab\n`);
    assert.equal(list.length, 2);
    assert.equal(list[0].secure, true);
    assert.equal(list[1].httpOnly, true);
    assert.equal(list[1].value, "v\twith tab");
    assert.throws(() => tr.parseCookies("not cookies"), /no cookies/);
  });

  it("decrypts Camouwolf's cookies (password-store=basic) on Linux", { skip: process.platform !== "linux" }, async () => {
    const dir = fs.mkdtempSync(path.join(dataDir, "wolfcookies-"));
    fs.mkdirSync(path.join(dir, "Default", "Network"), { recursive: true });
    const db = new DatabaseSync(path.join(dir, "Default", "Network", "Cookies"));
    db.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');");
    db.exec(
      "CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, is_persistent INTEGER)",
    );
    const key = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
    const plain = Buffer.concat([createHash("sha256").update(".a.example").digest(), Buffer.from("secret-value")]);
    const c = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    const enc = Buffer.concat([Buffer.from("v10"), c.update(plain), c.final()]);
    const expires = (BigInt(Math.floor(Date.now() / 1000) + 3600) + 11644473600n) * 1000000n;
    db.prepare("INSERT INTO cookies VALUES (?, ?, '', ?, '/', ?, 1, 1, 0, 1)").run(".a.example", "sid", enc, expires);
    // A session cookie Chromium left in the file: Camouwolf deletes it when it starts again.
    db.prepare("INSERT INTO cookies VALUES (?, ?, 'v', X'', '/', 0, 0, 0, 1, 0)").run(".a.example", "session");
    db.close();
    const got = await tr.readProfile({ engine: "camouwolf", dir });
    assert.equal(got.cookies.length, 1);
    assert.equal(got.cookies[0].value, "secret-value");
    assert.equal(got.cookies[0].sameSite, "None");
    assert.deepEqual(got.warnings, []);
  });

  it("refuses folders outside the app's data", async () => {
    await assert.rejects(tr.readProfile({ engine: "camoucat", dir: os.homedir() }), /outside/);
  });
});

describe("cookie lifetime", () => {
  it("caps an expiry at 400 days, as browsers do, and leaves the others alone", () => {
    const now = 1_800_000_000;
    const c = { name: "a", value: "1", domain: "a.example", path: "/", httpOnly: false, secure: false, sameSite: "Lax" as const };
    assert.equal(tr.capped({ ...c, expires: now + 5 * 365 * 86400 }, now).expires, now + 400 * 86400);
    assert.equal(tr.capped({ ...c, expires: now + 399 * 86400 }, now).expires, now + 399 * 86400);
    assert.equal(tr.capped({ ...c, expires: -1 }, now).expires, -1);
  });
});

describe("profile lists from other tools", () => {
  const write = (name: string, body: string) => {
    const f = path.join(dataDir, name);
    fs.writeFileSync(f, body);
    return f;
  };

  it("reads a CSV with split proxy columns and cookies", () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const cookie = JSON.stringify([{ domain: ".a.example", name: "s", value: "1", expirationDate: future }]).replace(/"/g, '""');
    const f = write(
      "ads.csv",
      `\uFEFFname,remark,proxytype,proxy host,proxy port,proxy user,proxy password,cookie,ua,group\n` +
        `Shop A,"note, with comma",socks5,1.2.3.4,1080,u,p,"${cookie}","Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0",Ads\n` +
        `Shop B,,,,,,,,"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",\n`,
    );
    const { rows, total } = tr.parseProfiles({ path: f });
    assert.equal(total, 2);
    assert.deepEqual(rows[0].proxy, { kind: "socks5", host: "1.2.3.4", port: 1080, username: "u", password: "p" });
    assert.equal(rows[0].notes, "note, with comma");
    assert.equal(rows[0].cookies.length, 1);
    assert.equal(rows[0].engine, "camoucat");
    assert.equal(rows[0].os, "windows");
    assert.equal(rows[0].group, "Ads");
    assert.equal(rows[1].proxy, null);
    assert.equal(rows[1].os, "macos");
    assert.equal(rows[1].engine, "camouwolf");
  });

  it("reads JSON with a nested proxy and a proxy string", () => {
    const f = write(
      "list.json",
      JSON.stringify({
        profiles: [
          { name: "A", proxy: { mode: "http", host: "h.example", port: 3128, username: "x", password: "y" }, tags: ["fb", "ads"] },
          { name: "B", proxy: "user:pass@10.0.0.1:8080", urls: "https://a.example\nb.example/path" },
          { name: "C", proxy: "not a proxy" },
        ],
      }),
    );
    const { rows } = tr.parseProfiles({ path: f });
    assert.deepEqual(rows[0].proxy, { kind: "http", host: "h.example", port: 3128, username: "x", password: "y" });
    assert.deepEqual(rows[0].tags, ["fb", "ads"]);
    assert.equal(rows[1].proxy?.host, "10.0.0.1");
    assert.deepEqual(rows[1].startUrls, ["https://a.example", "b.example/path"]);
    assert.deepEqual(rows[2].problems, ["proxy"]);
  });
});
