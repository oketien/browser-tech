import assert from "node:assert/strict";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";

// The modules read their data folder when they load, so set it first.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-cookies-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
const cookies = await import("../cookies.js");
const storage = await import("../storage.js");
const leveldb = await import("../leveldb.js");
const { uncompress } = await import("../snappy.js");
const robot = await import("../robot.js");
const launch = await import("../launch.js");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const DAY = 86400;
const future = Math.floor(Date.now() / 1000) + 30 * DAY;
const past = Math.floor(Date.now() / 1000) - DAY;

function firefoxProfile(name: string) {
  const dir = path.join(dataDir, "profiles", name, "data");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "cookies.sqlite"));
  db.exec(
    "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, lastAccessed INTEGER, creationTime INTEGER, isSecure INTEGER, isHttpOnly INTEGER, inBrowserElement INTEGER DEFAULT 0, sameSite INTEGER DEFAULT 0, schemeMap INTEGER DEFAULT 0, isPartitionedAttributeSet INTEGER DEFAULT 0, updateTime INTEGER, CONSTRAINT moz_uniqueid UNIQUE (name, host, path, originAttributes))",
  );
  db.exec("PRAGMA user_version = 17");
  const add = db.prepare("INSERT INTO moz_cookies (name, value, host, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) VALUES (?, ?, ?, ?, ?, 0, 0, 1, ?)");
  add.run("old", "1", ".example.com", "/", future * 1000, "");
  add.run("gone", "2", "example.com", "/", past * 1000, "");
  add.run("other", "3", "other.org", "/", future * 1000, "");
  add.run("box", "4", ".example.com", "/", future * 1000, "^userContextId=1");
  db.close();
  return dir;
}

const CHROMIUM_SCHEMA = [
  "CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)",
  "CREATE TABLE cookies(creation_utc INTEGER NOT NULL,host_key TEXT NOT NULL,top_frame_site_key TEXT NOT NULL,name TEXT NOT NULL,value TEXT NOT NULL,encrypted_value BLOB NOT NULL,path TEXT NOT NULL,expires_utc INTEGER NOT NULL,is_secure INTEGER NOT NULL,is_httponly INTEGER NOT NULL,last_access_utc INTEGER NOT NULL,has_expires INTEGER NOT NULL,is_persistent INTEGER NOT NULL,priority INTEGER NOT NULL,samesite INTEGER NOT NULL,source_scheme INTEGER NOT NULL,source_port INTEGER NOT NULL,last_update_utc INTEGER NOT NULL,source_type INTEGER NOT NULL,has_cross_site_ancestor INTEGER NOT NULL)",
  "CREATE UNIQUE INDEX cookies_unique_index ON cookies(host_key, top_frame_site_key, has_cross_site_ancestor, name, path, source_scheme, source_port)",
  "INSERT INTO meta VALUES ('version', '24')",
];

function chromiumProfile(name: string) {
  const dir = path.join(dataDir, "profiles", name, "data");
  fs.mkdirSync(path.join(dir, "Default"), { recursive: true });
  const db = new DatabaseSync(path.join(dir, "Default", "Cookies"));
  for (const s of CHROMIUM_SCHEMA) db.exec(s);
  db.close();
  return dir;
}

describe("cookies on disk (Firefox)", () => {
  const dir = firefoxProfile("ff");
  const id = "not-running";

  it("lists live cookies, expired ones only when asked, never container ones", async () => {
    const live = await cookies.list({ id, engine: "camoucat", dir });
    assert.deepEqual(live.cookies.map((c) => c.name).sort(), ["old", "other"]);
    assert.equal(live.live, false);
    const all = await cookies.list({ id, engine: "camoucat", dir, expired: true });
    assert.deepEqual(all.cookies.map((c) => c.name).sort(), ["gone", "old", "other"]);
  });

  it("writes, replaces and removes, keeping the milliseconds unit", async () => {
    const r = await cookies.write({
      id,
      engine: "camoucat",
      dir,
      set: [
        { name: "old", value: "new value", domain: ".example.com", path: "/", expires: future, sameSite: "Strict", httpOnly: true },
        { name: "fresh", value: "x", domain: "example.com", path: "/a", expires: future, secure: true },
      ],
      remove: [{ name: "other", domain: "other.org", path: "/" }],
    });
    assert.deepEqual({ set: r.set, removed: r.removed, queued: r.queued }, { set: 2, removed: 1, queued: 0 });
    const db = new DatabaseSync(path.join(dir, "cookies.sqlite"), { readOnly: true });
    const rows = db.prepare("SELECT name, value, host, expiry, sameSite, isHttpOnly, schemeMap FROM moz_cookies WHERE originAttributes = '' ORDER BY name").all();
    db.close();
    assert.deepEqual(
      rows.map((x) => [x.name, x.value, x.host, x.expiry, x.sameSite, x.isHttpOnly, x.schemeMap]),
      [
        ["fresh", "x", "example.com", future * 1000, 1, 0, 2],
        ["gone", "2", "example.com", past * 1000, 1, 0, 0],
        ["old", "new value", ".example.com", future * 1000, 2, 1, 3],
      ],
    );
  });

  it("queues session cookies for the next launch and lists them", async () => {
    const r = await cookies.write({ id, engine: "camoucat", dir, set: [{ name: "sess", value: "s", domain: "example.com", path: "/", expires: -1 }] });
    assert.equal(r.queued, 1);
    const queue = JSON.parse(fs.readFileSync(path.join(dir, cookies.IMPORT_FILE), "utf8"));
    assert.equal(queue.cookies[0].name, "sess");
    const l = await cookies.list({ id, engine: "camoucat", dir });
    assert.equal(l.cookies.find((c) => c.name === "sess")?.queued, true);
    // Removing it takes it out of the queue; an empty queue leaves no file.
    await cookies.write({ id, engine: "camoucat", dir, remove: [{ name: "sess", domain: "example.com", path: "/" }] });
    assert.equal(fs.existsSync(path.join(dir, cookies.IMPORT_FILE)), false);
  });

  it("clears expired cookies, a domain with its subdomains, or everything", async () => {
    assert.equal((await cookies.write({ id, engine: "camoucat", dir, clear: "expired" })).removed, 1);
    await cookies.write({ id, engine: "camoucat", dir, set: [{ name: "sub", value: "1", domain: "a.example.com", path: "/", expires: future }] });
    const r = await cookies.write({ id, engine: "camoucat", dir, clear: ["example.com"] });
    assert.equal(r.removed, 3);
    assert.deepEqual((await cookies.list({ id, engine: "camoucat", dir })).cookies, []);
    // The container's cookie is not the profile's to clear.
    const db = new DatabaseSync(path.join(dir, "cookies.sqlite"), { readOnly: true });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM moz_cookies").get() as { n: number }).n, 1);
    db.close();
  });

  it("refuses folders outside the app and malformed cookies", async () => {
    await assert.rejects(cookies.list({ id, engine: "camoucat", dir: os.tmpdir() }), /outside/);
    await assert.rejects(cookies.write({ id, engine: "camoucat", dir, set: [{ name: "a;b", value: "", domain: "x.com" }] }), /not valid/);
  });
});

describe("cookies on disk: lifetime", () => {
  it("writes a cookie that ends past 400 days ahead with its expiry capped", async () => {
    const dir = firefoxProfile("ff-long");
    const now = Math.floor(Date.now() / 1000);
    const r = await cookies.write({ id: "not-running", engine: "camoucat", dir, set: [{ name: "long", value: "1", domain: "example.com", path: "/", expires: now + 5 * 365 * DAY }] });
    assert.deepEqual([r.set, r.failed], [1, 0]);
    const long = (await cookies.list({ id: "not-running", engine: "camoucat", dir })).cookies.find((c) => c.name === "long");
    assert.ok(long && long.expires <= now + 400 * DAY + 1 && long.expires >= now + 400 * DAY - 5, `expires ${long?.expires}`);
  });
});

describe("cookies on disk (Chromium)", () => {
  const dir = chromiumProfile("cr");
  const id = "not-running";
  const key = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");

  it("writes values encrypted as Camouwolf does, with the host hash", async () => {
    if (process.platform !== "linux") return; // the key is the OS's elsewhere
    await cookies.write({
      id,
      engine: "camouwolf",
      dir,
      set: [
        { name: "a", value: "hello", domain: ".example.com", path: "/", expires: future, sameSite: "None", secure: true },
        { name: "s", value: "later", domain: "example.com", path: "/", expires: -1 },
      ],
    });
    const db = new DatabaseSync(path.join(dir, "Default", "Cookies"), { readOnly: true });
    const st = db.prepare("SELECT * FROM cookies");
    st.setReadBigInts(true);
    const row = st.get() as Record<string, unknown>;
    db.close();
    const enc = Buffer.from(row.encrypted_value as Uint8Array);
    assert.equal(enc.subarray(0, 3).toString(), "v10");
    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    const plain = Buffer.concat([d.update(enc.subarray(3)), d.final()]);
    assert.deepEqual(plain.subarray(0, 32), createHash("sha256").update(".example.com").digest());
    assert.equal(plain.subarray(32).toString(), "hello");
    assert.equal(row.value, "");
    assert.equal(row.samesite, 0n);
    assert.equal(row.source_scheme, 2n);
    assert.equal(row.has_cross_site_ancestor, 1n);
    assert.equal(row.expires_utc, (BigInt(future) + 11644473600n) * 1_000_000n);
    // Read back through the same reader the import uses.
    const l = await cookies.list({ id, engine: "camouwolf", dir });
    assert.deepEqual(
      l.cookies.map((c) => [c.name, c.value, !!(c as { queued?: boolean }).queued]).sort(),
      [
        ["a", "hello", false],
        ["s", "later", true],
      ],
    );
  });

  it("queues everything while the browser has no cookie file yet", async () => {
    const fresh = path.join(dataDir, "profiles", "new", "data");
    const r = await cookies.write({ id, engine: "camouwolf", dir: fresh, set: [{ name: "a", value: "1", domain: "x.com", path: "/", expires: future }] });
    assert.deepEqual([r.set, r.queued], [1, 1]);
  });
});

describe("cookie text", () => {
  const list = [
    { name: "a", value: "1", domain: ".example.com", path: "/", expires: future, httpOnly: true, secure: true, sameSite: "None" as const },
    { name: "b", value: "2", domain: "example.com", path: "/x", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" as const },
  ];

  it("exports Cookie-Editor JSON that the importer reads back the same", async () => {
    const { text } = cookies.format({ cookies: list, format: "json" });
    const json = JSON.parse(text);
    assert.equal(json[0].sameSite, "no_restriction");
    assert.equal(json[0].hostOnly, false);
    assert.equal(json[1].session, true);
    const { parseCookies } = await import("../transfer.js");
    assert.deepEqual(parseCookies(text), list);
  });

  it("exports Netscape cookies.txt that the importer reads back", async () => {
    const { text } = cookies.format({ cookies: list, format: "netscape" });
    assert.match(text, /^#HttpOnly_\.example\.com\tTRUE\t\/\tTRUE\t\d+\ta\t1$/m);
    const { parseCookies } = await import("../transfer.js");
    const back = parseCookies(text);
    assert.deepEqual(back.map((c) => [c.name, c.domain, c.path, c.expires, c.httpOnly, c.secure]), list.map((c) => [c.name, c.domain, c.path, c.expires, c.httpOnly, c.secure]));
  });

  it("turns a domain cookie on an IP address into a host cookie", () => {
    assert.equal(cookies.cleanCookies([{ name: "a", value: "", domain: ".127.0.0.1" }])[0].domain, "127.0.0.1");
  });

  it("never makes a cookie Secure: SameSite=None without Secure becomes Lax", () => {
    const [plain, secure, strict] = cookies.cleanCookies([
      { name: "a", value: "1", domain: "10.0.0.1", sameSite: "None", secure: false },
      { name: "b", value: "2", domain: ".example.com", sameSite: "None", secure: true },
      { name: "c", value: "3", domain: "10.0.0.1", sameSite: "Strict" },
    ]);
    assert.deepEqual([plain.secure, plain.sameSite], [false, "Lax"]);
    assert.deepEqual([secure.secure, secure.sameSite], [true, "None"]);
    assert.deepEqual([strict.secure, strict.sameSite], [false, "Strict"]);
    // The export says what the browser has: not Secure, Lax.
    const json = JSON.parse(cookies.format({ cookies: [{ name: "a", value: "1", domain: "10.0.0.1", sameSite: "None", secure: false }], format: "json" }).text);
    assert.deepEqual([json[0].secure, json[0].sameSite], [false, "lax"]);
  });
});

describe("adding cookies to a running browser", () => {
  const now = Math.floor(Date.now() / 1000);
  // A browser that, like Camoucat, drops a cookie past its 400-day cap without an error,
  // and, like Chromium, refuses a whole batch with one bad cookie in it.
  function browser() {
    const jar = new Map<string, { name: string; domain: string; path: string; expires: number }>();
    const given: { name: string; expires?: number }[] = [];
    const context = {
      given,
      async addCookies(list: { name: string; url?: string; domain?: string; path?: string; expires?: number }[]) {
        if (list.some((c) => c.name === "bad")) throw new Error("Invalid cookie fields");
        for (const c of list) {
          given.push(c);
          if ((c.expires ?? 0) > Date.now() / 1000 + 400 * DAY || c.name === "dropped") continue;
          const domain = c.url ? new URL(c.url).hostname : (c.domain as string);
          jar.set(`${domain} ${c.name}`, { name: c.name, domain, path: c.path ?? "/", expires: c.expires ?? -1 });
        }
      },
      async cookies() {
        return [...jar.values()];
      },
    };
    return context;
  }
  const c = (name: string, expires: number, domain = "example.com") => ({ name, value: "1", domain, path: "/", expires, httpOnly: false, secure: false, sameSite: "Lax" as const });

  it("caps expiries at 400 days so the browser keeps the cookie", async () => {
    const b = browser();
    const r = await launch.addCookies(b as never, "camoucat", [c("short", now + 3600), c("long", now + 5 * 365 * DAY, ".example.com")]);
    assert.deepEqual(r, { cookies: 2, cookiesFailed: 0 });
    const long = b.given.find((x) => x.name === "long");
    assert.ok(long?.expires !== undefined && long.expires <= now + 400 * DAY + 1 && long.expires > now + 399 * DAY);
  });

  it("counts the cookies the browser refused, with an error or without one", async () => {
    const b = browser();
    const r = await launch.addCookies(b as never, "camoucat", [c("ok", now + 3600), c("bad", now + 3600), c("dropped", -1), c("old", now - 3600)]);
    // "old" is expired: the browser deletes it, as it would one a site sets; it is not a failure.
    assert.deepEqual(r, { cookies: 2, cookiesFailed: 2 });
  });
});

describe("sign-in check", () => {
  const now = Date.now() / 1000;
  const c = (name: string, domain: string, expires: number) => ({ name, value: "v", domain, path: "/", expires, httpOnly: true, secure: true, sameSite: "Lax" as const });

  it("needs every cookie a site lists under all, and any one under any", () => {
    const s = cookies.summarize([c("c_user", ".facebook.com", future), c("xs", ".facebook.com", future - DAY), c("SID", ".google.com", -1), c("xs", ".instagram.com", future)], 7, now);
    assert.deepEqual(s.sites, [
      { id: "google", state: "in", expires: -1 },
      { id: "facebook", state: "in", expires: future - DAY },
    ]);
    assert.equal(cookies.summarize([c("c_user", ".facebook.com", future)], 7, now).sites.length, 0);
  });

  it("tells an expired sign-in and counts what ends soon", () => {
    const s = cookies.summarize([c("auth_token", ".x.com", past), c("other", "a.com", now + 2 * DAY), c("old", "a.com", past)], 7, now);
    assert.deepEqual(s.sites, [{ id: "x", state: "expired", expires: past }]);
    assert.deepEqual([s.total, s.expired, s.soon, s.session, s.domains], [3, 2, 1, 0, 2]);
  });
});

describe("snappy and LevelDB", () => {
  it("decompresses literals and overlapping copies", () => {
    // 12 bytes: literal "abc", then copy 9 bytes from 3 back.
    assert.equal(uncompress(Buffer.from([12, 0x08, 0x61, 0x62, 0x63, 0x15, 0x03])).toString(), "abcabcabcabc");
    assert.throws(() => uncompress(Buffer.from([5, 0x15, 0x03])), /bad copy/);
  });

  const varint = (n: number) => {
    const out: number[] = [];
    while (n >= 0x80) {
      out.push((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    out.push(n);
    return Buffer.from(out);
  };
  const str = (b: Buffer) => Buffer.concat([varint(b.length), b]);
  const latin = (s: string) => Buffer.concat([Buffer.from([1]), Buffer.from(s, "latin1")]);
  const utf16 = (s: string) => Buffer.concat([Buffer.from([0]), Buffer.from(s, "utf16le")]);
  const lsKey = (origin: string, key: Buffer) => Buffer.concat([Buffer.from(`_${origin}\0`, "latin1"), key]);

  function logFile(batches: { seq: number; ops: [number, Buffer, Buffer?][] }[]): Buffer {
    const records = batches.map(({ seq, ops }) => {
      const head = Buffer.alloc(12);
      head.writeBigUInt64LE(BigInt(seq), 0);
      head.writeUInt32LE(ops.length, 8);
      return Buffer.concat([head, ...ops.map(([t, k, v]) => Buffer.concat([Buffer.from([t]), str(k), ...(v ? [str(v)] : [])]))]);
    });
    return Buffer.concat(
      records.map((r) => {
        const h = Buffer.alloc(7);
        h.writeUInt16LE(r.length, 4);
        h[6] = 1; // a whole record
        return Buffer.concat([h, r]);
      }),
    );
  }

  /** A table with one data block, stored as snappy literals when `snappy`. */
  function tableFile(entries: [Buffer, number, Buffer][], snappy: boolean): Buffer {
    const parts: Buffer[] = [];
    for (const [k, seq, v] of entries) {
      const trailer = Buffer.alloc(8);
      trailer.writeBigUInt64LE((BigInt(seq) << 8n) | 1n);
      const ikey = Buffer.concat([k, trailer]);
      parts.push(varint(0), varint(ikey.length), varint(v.length), ikey, v);
    }
    const restarts = Buffer.alloc(8);
    restarts.writeUInt32LE(0, 0);
    restarts.writeUInt32LE(1, 4);
    const raw = Buffer.concat([...parts, restarts]);
    const body = snappy ? Buffer.concat([varint(raw.length), Buffer.from([0xf0, raw.length - 1]), raw]) : raw;
    const data = Buffer.concat([body, Buffer.from([snappy ? 1 : 0, 0, 0, 0, 0])]);
    const handle = Buffer.concat([varint(0), varint(body.length)]);
    const lastKey = Buffer.concat([entries[entries.length - 1][0], Buffer.alloc(8, 0xff)]);
    const index = Buffer.concat([varint(0), varint(lastKey.length), varint(handle.length), lastKey, handle, restarts]);
    const indexAt = data.length;
    const footer = Buffer.alloc(48);
    const handles = Buffer.concat([varint(0), varint(0), varint(indexAt), varint(index.length)]);
    handles.copy(footer);
    Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]).copy(footer, 40);
    return Buffer.concat([data, index, Buffer.from([0, 0, 0, 0, 0]), footer]);
  }

  it("reads tables and logs, newest value winning and deletions applied", () => {
    const dir = path.join(dataDir, "ldb");
    fs.mkdirSync(dir, { recursive: true });
    const o = "https://site.test";
    fs.writeFileSync(
      path.join(dir, "000005.ldb"),
      tableFile(
        [
          [Buffer.from(`META:${o}`), 1, Buffer.from("meta")],
          [lsKey(o, latin("a")), 2, latin("old")],
          [lsKey(o, latin("b")), 3, utf16("xin chào")],
        ],
        true,
      ),
    );
    fs.writeFileSync(
      path.join(dir, "000006.log"),
      logFile([
        { seq: 10, ops: [[1, lsKey(o, latin("a")), latin("new")], [0, lsKey(o, latin("b"))]] },
        { seq: 12, ops: [[1, lsKey(o, utf16("ключ")), latin("v")]] },
      ]),
    );
    const all = leveldb.readAll(dir);
    assert.equal(all.get(`_${o}\0\u0001a`)?.toString("latin1"), "\u0001new");
    assert.equal(all.has(`_${o}\0\u0001b`), false);
    assert.equal(all.size, 3);
  });

  it("finds a closed Chromium profile's localStorage", async () => {
    const dir = path.join(dataDir, "profiles", "ls", "data");
    const ldb = path.join(dir, "Default", "Local Storage", "leveldb");
    fs.mkdirSync(ldb, { recursive: true });
    const o = "https://site.test";
    fs.writeFileSync(
      path.join(ldb, "000003.log"),
      logFile([
        {
          seq: 1,
          ops: [
            [1, Buffer.from(`META:${o}`), Buffer.from("m")],
            [1, lsKey(o, latin("theme")), latin("dark")],
            [1, lsKey(o, utf16("tên")), utf16("giá trị")],
            [1, Buffer.from(`META:${o}/^0https://top.test`), Buffer.from("m")],
          ],
        },
      ]),
    );
    fs.mkdirSync(path.join(dir, "Default", "IndexedDB", "https_site.test_0.indexeddb.leveldb"), { recursive: true });
    fs.mkdirSync(path.join(dir, "Default", "IndexedDB", "http_localhost_8080.indexeddb.leveldb"), { recursive: true });
    const r = storage.origins({ id: "x", engine: "camouwolf", dir });
    assert.deepEqual(
      r.origins.map((x) => [x.origin, x.local, x.idb]).sort(),
      [
        ["http://localhost:8080", null, null],
        ["https://site.test", 2, null],
      ],
    );
    const items = await storage.localGet({ id: "x", engine: "camouwolf", dir, origin: o });
    assert.deepEqual(items.items, [
      { key: "tên", value: "giá trị" },
      { key: "theme", value: "dark" },
    ]);
  });

  it("lists a Firefox site's IndexedDB names, without leftovers of aborted opens", () => {
    const dir = path.join(dataDir, "ff-idb");
    const idb = path.join(dir, "storage", "default", "https+++shop.test", "idb");
    fs.mkdirSync(idb, { recursive: true });
    const make = (file: string, name: string, version: number) => {
      const db = new DatabaseSync(path.join(idb, file));
      db.exec("CREATE TABLE database (name TEXT, origin TEXT, version INTEGER)");
      db.prepare("INSERT INTO database VALUES (?, ?, ?)").run(name, "https://shop.test", version);
      db.close();
    };
    make("1sbhdop.sqlite", "shopdb", 2);
    make("2neop.sqlite", "nope", 0);
    const r = storage.origins({ id: "x", engine: "camoucat", dir });
    assert.deepEqual(r.origins.map((x) => [x.origin, x.idb]), [["https://shop.test", ["shopdb"]]]);
  });
});

describe("storage helpers", () => {
  it("decodes Firefox origin folders and skips containers", () => {
    assert.equal(storage.firefoxOrigin("https+++example.com"), "https://example.com");
    assert.equal(storage.firefoxOrigin("http+++127.0.0.1+18500"), "http://127.0.0.1:18500");
    assert.equal(storage.firefoxOrigin("https+++example.com^userContextId=1"), null);
    assert.equal(storage.firefoxOrigin("moz-extension+++abc"), null);
  });

  it("decodes Chromium IndexedDB folders", () => {
    assert.equal(storage.chromiumIdbOrigin("https_example.com_0.indexeddb.leveldb"), "https://example.com");
    assert.equal(storage.chromiumIdbOrigin("http_127.0.0.1_18500.indexeddb.leveldb"), "http://127.0.0.1:18500");
    assert.equal(storage.chromiumIdbOrigin("chrome-extension_abc_0.indexeddb.leveldb"), null);
  });

  it("accepts only http(s) origins", () => {
    assert.equal(storage.originOf("https://example.com/path?q"), "https://example.com");
    assert.throws(() => storage.originOf("file:///etc"), /origin/);
    assert.throws(() => storage.originOf("javascript:alert(1)"), /origin/);
  });

  it("refuses editing a closed profile's site data", async () => {
    await assert.rejects(storage.localSet({ id: "closed", origin: "https://a.com", set: { a: "1" } }), /open the profile/);
  });
});

describe("robot", () => {
  it("cleans the site list", () => {
    assert.deepEqual(robot.urlsOf(["example.com", "https://a.org/x", "# note", "ftp://x", "javascript:alert(1)", "example.com", ""]), [
      "https://example.com/",
      "https://a.org/x",
    ]);
  });

  it("needs a running profile", async () => {
    await assert.rejects(robot.browse({ id: "nope", urls: ["a.com"] }), /not running/);
  });
});
