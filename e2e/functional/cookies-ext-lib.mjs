// Helpers for the "cookies-ext" functional tests (PLAN groups G and H):
// pages that set and show cookies, readers for the browsers' own SQLite
// files, and builders for small test extensions (.zip, .xpi, signed CRX3).

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { startApp, waitUntil, webServer } from "./harness.mjs";

export const DAY = 86400;
export const nowS = () => Math.floor(Date.now() / 1000);

/** "a=1; b=2" -> { a: "1", b: "2" } (the last of a repeated name wins). */
export function cookieMap(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** A cookie as the app's cookie API takes it. */
export function cookie(name, value, extra = {}) {
  return { name, value, domain: "127.0.0.1", path: "/", expires: nowS() + 30 * DAY, httpOnly: false, secure: false, sameSite: "Lax", ...extra };
}

export const byName = (list) => Object.fromEntries((list ?? []).map((c) => [c.name, c]));

const PAGE = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

/**
 * The test site: /set-cookies sets two cookies by header (one persistent and
 * HttpOnly, one for the session) and two from script; /show is a plain page
 * whose request headers are kept; /robot/... is a small site to browse;
 * /storage writes localStorage and an IndexedDB database.
 */
export async function testSite() {
  const routes = {
    "/set-cookies": (req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": ["srv_p=fromServer; Max-Age=2592000; Path=/; HttpOnly", "srv_s=sessionServer; Path=/"],
      });
      res.end(
        PAGE(
          "set",
          `<p>cookies</p><script>
            document.cookie = "js_p=fromScript; max-age=2592000; path=/";
            document.cookie = "js_s=sessionScript; path=/";
            document.title = "set-done";
          </script>`,
        ),
      );
    },
    "/show": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(PAGE("show", `<pre id="c"></pre><script>document.getElementById("c").textContent = document.cookie;</script>`));
    },
    "/robot/": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": "robot_seen=1; Max-Age=2592000; Path=/" });
      res.end(PAGE("Robot home", robotLinks()));
    },
    "/robot/article-1": robotPage("Article 1"),
    "/robot/article-2": robotPage("Article 2"),
    "/robot/news": robotPage("News"),
    "/robot/second/": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": "robot_second=1; Max-Age=2592000; Path=/" });
      res.end(PAGE("Robot second", robotLinks()));
    },
    "/storage": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        PAGE(
          "storage",
          `<script>
            localStorage.setItem("page_key", "page value");
            localStorage.setItem("unicode", "Tiếng Việt ✓");
            const r = indexedDB.open("shop", 3);
            r.onupgradeneeded = () => {
              const db = r.result;
              const s = db.createObjectStore("items", { keyPath: "id" });
              s.createIndex("by_name", "name");
              db.createObjectStore("kv");
            };
            r.onsuccess = () => {
              const db = r.result;
              const t = db.transaction(["items", "kv"], "readwrite");
              t.objectStore("items").put({ id: 1, name: "apple", added: new Date("2026-01-02T03:04:05Z"), tags: new Set(["a"]) });
              t.objectStore("items").put({ id: 2, name: "pear", n: 2 });
              t.objectStore("kv").put("plain", "k1");
              t.oncomplete = () => { db.close(); document.title = "storage-done"; };
            };
          </script>`,
        ),
      );
    },
    "/storage-show": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(PAGE("storage-show", `<p>show</p>`));
    },
    // The site's own script (its main world, not an automation one) reads its
    // storage and shows it as JSON in #out; title "check-done" when finished.
    "/storage-check": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        PAGE(
          "storage-check",
          `<pre id="out"></pre><script>
            const done = (o) => { document.getElementById("out").textContent = JSON.stringify(o); document.title = "check-done"; };
            const local = Object.fromEntries(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)]));
            const kind = (v) => Object.prototype.toString.call(v).slice(8, -1);
            const shown = (v) => (v instanceof Date ? v.toISOString() : v instanceof Set ? [...v] : v);
            try {
              const r = indexedDB.open("shop");
              r.onerror = () => done({ local, error: String(r.error) });
              r.onupgradeneeded = () => { r.transaction.abort(); };
              r.onsuccess = () => {
                const db = r.result;
                const t = db.transaction(["items", "kv"]);
                const out = { local, items: [], kv: [] };
                t.objectStore("items").getAll().onsuccess = (e) => {
                  out.items = e.target.result.map((x) => Object.fromEntries(Object.keys(x).sort().map((k) => [k, { type: kind(x[k]), value: shown(x[k]) }])));
                };
                t.objectStore("kv").getAll().onsuccess = (e) => { out.kv = e.target.result; };
                t.oncomplete = () => { db.close(); done(out); };
                t.onerror = () => done({ local, error: String(t.error) });
              };
            } catch (e) { done({ local, error: String(e) }); }
          </script>`,
        ),
      );
    },
  };
  for (const bad of ["/robot/logout", "/robot/cart", "/robot/settings", "/robot/file.zip", "/robot/account"]) {
    routes[bad] = robotPage(`forbidden ${bad}`);
  }
  return webServer(routes);
}

function robotLinks() {
  const a = (href, text) => `<p><a href="${href}" style="display:inline-block;padding:8px 20px;font-size:20px">${text}</a></p>`;
  return [
    "<h1>Robot site</h1>",
    a("/robot/article-1", "First article"),
    a("/robot/article-2", "Second article"),
    a("/robot/news", "News"),
    a("/robot/logout", "Log out"),
    a("/robot/cart", "Cart"),
    a("/robot/settings", "Settings"),
    a("/robot/account", "My account"),
    a("/robot/file.zip", "Download"),
    `<div style="height:2400px">long page</div>`,
  ].join("\n");
}

function robotPage(title) {
  return (req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(PAGE(title, `<h1>${title}</h1>${robotLinks()}`));
  };
}

/**
 * A site on a non-loopback address of this machine (the docker bridge,
 * 172.17.0.1, reachable from this host only). Browsers treat 127.0.0.1 as a
 * secure origin and send Secure cookies to it over http; here, as on a real
 * http:// site, they do not. Null when no such address is up.
 */
export async function plainHttpSite(host = "172.17.0.1") {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const p = new URL(req.url, "http://x").pathname;
    if (p === "/set-cookies") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": ["h_srv=fromServer; Max-Age=2592000; Path=/"] });
      return res.end(PAGE("set", `<script>document.cookie = "h_js=fromScript; max-age=2592000; path=/"; document.title = "set-done";</script>`));
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(PAGE("Test page", `<p>${p}</p>`));
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, host, resolve);
    });
  } catch {
    return null;
  }
  const { port } = server.address();
  return { host, port, url: `http://${host}:${port}`, requests, close: () => new Promise((r) => server.close(() => r())) };
}

/** The Cookie header the server saw on the last request to `pathname`. */
export function lastCookieHeader(web, pathname) {
  const hits = web.requests.filter((r) => new URL(r.url, "http://x").pathname === pathname);
  return hits.length ? (hits.at(-1).headers.cookie ?? "") : null;
}

/** Loads /show and returns the cookies the request carried and the page's document.cookie. */
export async function seenCookies(page, web, tag) {
  const p = `/show-${tag}-${crypto.randomBytes(3).toString("hex")}`;
  // /show-* is served by the default page; only the header matters there.
  await page.goto(`${web.url}${p}`);
  const header = lastCookieHeader(web, p);
  const doc = await page.evaluate(() => document.cookie);
  return { header: cookieMap(header), doc: cookieMap(doc), rawHeader: header, rawDoc: doc };
}

/* ------------------------------------------------------------ SQLite files of a closed browser */

/** Rows of `sql` from a copy of an SQLite file (with its WAL), so a lock does not matter. */
export function sqliteRows(file, sql, ...params) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-func-sqlite-"));
  try {
    const copy = path.join(dir, path.basename(file));
    fs.copyFileSync(file, copy);
    for (const ext of ["-wal", "-shm", "-journal"]) if (fs.existsSync(file + ext)) fs.copyFileSync(file + ext, copy + ext);
    const db = new DatabaseSync(copy);
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function profileDataDir(app, id) {
  return path.join(app.data, "profiles", id, "data");
}

/* ------------------------------------------------------------ extension packages */

/** A zip (deflated entries, as packers make them). */
export function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const entries = Object.entries(files);
  for (const [name, content] of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const packed = zlib.deflateRawSync(data);
    const n = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // made by Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, packed);
    centrals.push(central, n);
    offset += 30 + n.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function varint(n) {
  const out = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
}
const field = (num, value) => Buffer.concat([varint(num * 8 + 2), varint(value.length), value]);

/** An RSA key pair as Chromium's packer makes one. */
export function crxKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateKey, publicDer: publicKey.export({ type: "spki", format: "der" }) };
}

/** Chromium's extension id for a public key. */
export function chromeIdOf(publicDer) {
  const hex = crypto.createHash("sha256").update(publicDer).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

/** A signed CRX3 file, as `chrome --pack-extension` writes it. */
export function crx3(zipBuf, key) {
  const crxId = crypto.createHash("sha256").update(key.publicDer).digest().subarray(0, 16);
  const signedData = field(1, crxId);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(signedData.length);
  const signature = crypto.sign("sha256", Buffer.concat([Buffer.from("CRX3 SignedData\x00", "latin1"), len, signedData, zipBuf]), key.privateKey);
  const header = Buffer.concat([field(2, Buffer.concat([field(1, key.publicDer), field(2, signature)])), field(10000, signedData)]);
  const head = Buffer.alloc(12);
  head.write("Cr24", 0, "latin1");
  head.writeUInt32LE(3, 4);
  head.writeUInt32LE(header.length, 8);
  return Buffer.concat([head, header, zipBuf]);
}

/**
 * A content script that marks every page it runs on:
 * data-<marker>="<version>|<extension id>" on <html>. With `counter`, it also
 * counts its runs in the extension's own storage.local and shows the count as
 * data-<marker>-n (the "storage" permission is added for it).
 */
function markerScript(marker, version, counter) {
  const attr = JSON.stringify(`data-${marker}`);
  let js = `const api = typeof browser !== "undefined" ? browser : chrome;
const el = document.documentElement;
el.setAttribute(${attr}, ${JSON.stringify(version)} + "|" + api.runtime.id);
`;
  if (counter) {
    const n = JSON.stringify(`data-${marker}-n`);
    js += `Promise.resolve(api.storage.local.get("n"))
  .then((o) => {
    const n = ((o && o.n) || 0) + 1;
    return Promise.resolve(api.storage.local.set({ n })).then(() => el.setAttribute(${n}, String(n)));
  })
  .catch((e) => el.setAttribute(${n}, "error: " + e));
`;
  }
  return js;
}

/** Files of a Manifest V3 Chromium extension whose content script marks pages. */
export function chromiumExtension({ name, version = "1.0.0", marker, permissions = [], hostPermissions = [], description = "Functional test extension", counter = false, extra = {}, manifestVersion = 3 }) {
  const manifest = {
    manifest_version: manifestVersion,
    name,
    version,
    description,
    permissions: counter ? [...new Set([...permissions, "storage"])] : permissions,
    ...(hostPermissions.length ? { host_permissions: hostPermissions } : {}),
    content_scripts: [{ matches: ["<all_urls>"], js: ["mark.js"], run_at: "document_end" }],
    ...extra,
  };
  return { "manifest.json": JSON.stringify(manifest, null, 2), "mark.js": markerScript(marker, version, counter) };
}

/** Files of a Firefox WebExtension (Manifest V2 unless `extra` says otherwise) whose content script marks pages. */
export function firefoxExtension({ name, version = "1.0.0", marker, geckoId, permissions = [], description = "Functional test extension", counter = false, extra = {} }) {
  const manifest = {
    manifest_version: 2,
    name,
    version,
    description,
    permissions: counter ? [...new Set([...permissions, "storage"])] : permissions,
    ...(geckoId ? { browser_specific_settings: { gecko: { id: geckoId } } } : {}),
    content_scripts: [{ matches: ["<all_urls>"], js: ["mark.js"], run_at: "document_end" }],
    ...extra,
  };
  return { "manifest.json": JSON.stringify(manifest, null, 2), "mark.js": markerScript(marker, version, counter) };
}

/** Writes `files` as a folder. */
export function writeFolder(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

/** The marker a test extension left on the page, or null. */
export async function markerOn(page, marker, timeoutMs = 15_000) {
  let value = null;
  await waitUntil(
    async () => {
      value = await page.evaluate((m) => document.documentElement.getAttribute(`data-${m}`), marker);
      return value !== null;
    },
    `marker ${marker}`,
    timeoutMs,
  ).catch(() => {});
  return value;
}

/**
 * Opens a profile through the API, runs `body({ page, context, browser })`,
 * then always disconnects and closes the profile (also when body throws).
 */
export async function withProfile(app, id, body, launchBody = {}) {
  const s = await app.launch(id, launchBody);
  try {
    return await body(s);
  } finally {
    await s.browser.close().catch(() => {});
    await app.stopProfile(id).catch(() => {});
  }
}

/** A promise that fails after `ms` (for page scripts, which have no timeout). */
export function within(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, no) => (timer = setTimeout(() => no(new Error(`timed out after ${ms} ms: ${what}`)), ms)))]).finally(() =>
    clearTimeout(timer),
  );
}

/**
 * startApp, once more when the engine's cold start missed the app's 30 s
 * first-call timeout (the project sits on a slow FUSE disk here and several
 * apps start at once; see harnessNotes).
 */
export async function startAppRetry(opts) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await startApp(opts);
    } catch (e) {
      if (attempt >= 4 || !/did not answer engine\.info/.test(String(e?.message))) throw e;
      process.stderr.write(`[${opts.name}] the engine started too slowly (attempt ${attempt}); starting the app again\n`);
    }
  }
}

/** Whether this machine can serve the plain http site (a bind probe; libuv lists only interfaces that are up). */
export async function canServePlainHttp(host = "172.17.0.1") {
  const s = await plainHttpSite(host);
  if (!s) return false;
  await s.close();
  return true;
}

/** Prints a step with the time, so slow steps show in the test output. */
export function stepLog(prefix) {
  const t0 = Date.now();
  return (msg) => process.stderr.write(`[${prefix} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}\n`);
}
