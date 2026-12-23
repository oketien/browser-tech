import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { crc32 } from "node:zlib";
import { after, describe, it } from "node:test";

// The modules read their data folder when they load, so set it first.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-ext-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
const ext = await import("../extensions.js");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

/** A zip with stored (uncompressed) entries. */
function zip(files: Record<string, string | Buffer>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const n = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function varint(n: number): Buffer {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
}
const field = (num: number, value: Buffer) => Buffer.concat([varint(num * 8 + 2), varint(value.length), value]);

function spki(): Buffer {
  return generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey.export({ type: "spki", format: "der" });
}

/** A CRX3 like the store serves: a second (store) key first, then the extension's own. */
function crx3(key: Buffer, body: Buffer): Buffer {
  const crxId = createHash("sha256").update(key).digest().subarray(0, 16);
  const proof = (k: Buffer) => field(2, Buffer.concat([field(1, k), field(2, Buffer.from("sig"))]));
  const header = Buffer.concat([proof(spki()), proof(key), field(10000, field(1, crxId))]);
  const head = Buffer.alloc(12);
  head.write("Cr24", 0, "latin1");
  head.writeUInt32LE(3, 4);
  head.writeUInt32LE(header.length, 8);
  return Buffer.concat([head, header, body]);
}

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");

describe("store references", () => {
  it("finds the Chrome id in a link or as typed", () => {
    assert.equal(ext.cwsId("https://chromewebstore.google.com/detail/cookie-editor/hlkenndednhfkekhgcdicdfddnkalmdm?hl=vi"), "hlkenndednhfkekhgcdicdfddnkalmdm");
    assert.equal(ext.cwsId(" nkbihfbeogaeaoehlefnkodbefgpgknn "), "nkbihfbeogaeaoehlefnkodbefgpgknn");
    assert.throws(() => ext.cwsId("metamask"), /not a Chrome Web Store/);
  });
  it("finds the add-on in an AMO link, or takes a slug or guid", () => {
    assert.equal(ext.amoRef("https://addons.mozilla.org/vi/firefox/addon/ether-metamask/?utm_source=x"), "ether-metamask");
    assert.equal(ext.amoRef("https://addons.mozilla.org/firefox/addon/cookie-editor"), "cookie-editor");
    assert.equal(ext.amoRef("{5a48d482-0dc9-4c22-ac9b-2be0332b564d}"), "{5a48d482-0dc9-4c22-ac9b-2be0332b564d}");
    assert.throws(() => ext.amoRef("https://example.com/addon/x"), /not an addons\.mozilla\.org link/);
  });
  it("compares versions part by part, as numbers", () => {
    assert.equal(ext.compareVersions("1.2.10", "1.2.9"), 1);
    assert.equal(ext.compareVersions("1.0", "1.0.0"), 0);
    assert.equal(ext.compareVersions("13.59.0.0", "13.61.0.0"), -1);
  });
});

describe("risks (73)", () => {
  it("flags what can take traffic past the proxy", () => {
    const r = ext.risksOf({ permissions: ["proxy", "storage", "<all_urls>", "webRequest"], optional_permissions: ["privacy"] });
    assert.deepEqual(r, [
      { code: "proxy", level: "high" },
      { code: "privacy", level: "medium", optional: true },
      { code: "all_traffic", level: "low" },
    ]);
  });
  it("calls a VPN by its name when it asks for nothing unusual", () => {
    assert.deepEqual(ext.risksOf({ permissions: ["storage"] }, "Super VPN", ""), [{ code: "vpn_like", level: "medium" }]);
    assert.deepEqual(ext.risksOf({ permissions: ["nativeMessaging"] }), [{ code: "native", level: "medium" }]);
    assert.deepEqual(ext.risksOf({ permissions: ["storage", "tabs"] }, "Dark Reader"), []);
  });
});

describe("packages", () => {
  const src = fs.mkdtempSync(path.join(dataDir, "src-"));

  it("reads a CRX3: keeps the extension's own key, so its id is the store's", async () => {
    const key = spki();
    const want = ext.chromeIdOf(key);
    const body = zip({
      "manifest.json": JSON.stringify({
        manifest_version: 3,
        name: "__MSG_appName__",
        description: "__MSG_appDesc__",
        default_locale: "en",
        version: "2.4.1",
        update_url: "https://clients2.google.com/service/update2/crx",
        permissions: ["storage", "proxy"],
        icons: { "16": "i16.png", "48": "i48.png" },
      }),
      "_locales/en/messages.json": JSON.stringify({ appName: { message: "Wallet" }, appDesc: { message: "Keeps keys" } }),
      "_locales/vi/messages.json": JSON.stringify({ APPNAME: { message: "Ví" } }),
      "i16.png": PNG,
      "i48.png": PNG,
    });
    const file = path.join(src, "w.crx");
    fs.writeFileSync(file, crx3(key, body));
    const r = await ext.add({ source: "file", path: file, entryId: "entry-crx", lang: "vi" });
    assert.equal(r.engine, "camouwolf");
    assert.equal(r.chromeId, want);
    assert.equal(r.storeId, want);
    assert.equal(r.name, "Ví");
    assert.equal(r.description, "Keeps keys");
    assert.equal(r.version, "2.4.1");
    assert.match(r.icon ?? "", /^data:image\/png;base64,/);
    assert.deepEqual(r.risks, [{ code: "proxy", level: "high" }]);
    const m = JSON.parse(fs.readFileSync(path.join(r.dir, "manifest.json"), "utf8"));
    assert.equal(m.key, key.toString("base64"));
    assert.equal(m.update_url, undefined);
    assert.ok(r.dir.startsWith(path.join(dataDir, "extensions", "entry-crx")));
  });

  it("gives a keyless Chromium package a key once, and keeps it for the next version", async () => {
    const dir = path.join(src, "unpacked", "inner");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Mine", version: "1.0" }));
    const z = path.join(src, "mine.zip");
    fs.writeFileSync(z, zip({ "mine/manifest.json": JSON.stringify({ manifest_version: 3, name: "Mine", version: "1.0" }) }));
    const a = await ext.add({ source: "file", path: z, entryId: "entry-mine" });
    assert.ok(a.key && a.chromeId);
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Mine", version: "1.1" }));
    const b = await ext.add({ source: "file", path: path.join(src, "unpacked"), engine: "camouwolf", entryId: "entry-mine", key: a.key });
    assert.equal(b.chromeId, a.chromeId);
    assert.equal(b.version, "1.1");
    assert.notEqual(b.dir, a.dir);
    // The source folder is left as it was.
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")).key, undefined);
    assert.deepEqual(ext.prune({ entryId: "entry-mine", keep: [b.dir] }), { removed: 1 });
    assert.ok(fs.existsSync(b.dir) && !fs.existsSync(a.dir));
  });

  it("names an extension in the app's language from a regional tag", async () => {
    // The app sends pt-BR, zh-CN, es-ES (src-tauri/src/i18n.rs): _locales
    // folders are pt_BR, zh_CN, and often just es.
    const z = path.join(src, "polyglot.zip");
    fs.writeFileSync(
      z,
      zip({
        "manifest.json": JSON.stringify({ manifest_version: 3, name: "__MSG_name__", version: "1.0", default_locale: "en" }),
        "_locales/en/messages.json": JSON.stringify({ name: { message: "Notes" } }),
        "_locales/pt_BR/messages.json": JSON.stringify({ name: { message: "Notas" } }),
        "_locales/zh_CN/messages.json": JSON.stringify({ name: { message: "笔记" } }),
        "_locales/es/messages.json": JSON.stringify({ name: { message: "Apuntes" } }),
      }),
    );
    const name = async (lang: string) => (await ext.add({ source: "file", path: z, entryId: `entry-poly-${lang}`, lang })).name;
    assert.equal(await name("pt-BR"), "Notas");
    assert.equal(await name("zh-CN"), "笔记");
    assert.equal(await name("es-ES"), "Apuntes");
    assert.equal(await name("ja"), "Notes", "no Japanese: the extension's default");
  });

  it("gives a Firefox package without an id a fixed gecko id", async () => {
    const xpi = path.join(src, "a.xpi");
    fs.writeFileSync(xpi, zip({ "manifest.json": JSON.stringify({ manifest_version: 2, name: "Tool", version: "3", applications: { gecko: { strict_min_version: "100.0" } } }) }));
    const a = await ext.add({ source: "file", path: xpi, entryId: "entry-xpi" });
    assert.equal(a.engine, "camoucat");
    assert.match(a.geckoId ?? "", /^\{[0-9a-f-]{36}\}$/);
    const m = JSON.parse(fs.readFileSync(path.join(a.dir, "manifest.json"), "utf8"));
    assert.equal(m.browser_specific_settings.gecko.id, a.geckoId);
    assert.equal(m.browser_specific_settings.gecko.strict_min_version, "100.0");
    assert.equal(m.applications, undefined);
    const b = await ext.add({ source: "file", path: xpi, entryId: "entry-xpi", geckoId: a.geckoId });
    assert.equal(b.geckoId, a.geckoId);
  });

  it("says when a manifest does not suit the engine", async () => {
    const z = path.join(src, "sw.zip");
    fs.writeFileSync(z, zip({ "manifest.json": JSON.stringify({ manifest_version: 3, name: "SW", version: "1", background: { service_worker: "bg.js" } }) }));
    assert.equal((await ext.add({ source: "file", path: z, engine: "camoucat", entryId: "entry-sw" })).fitsEngine, false);
    assert.equal((await ext.add({ source: "file", path: z, engine: "camouwolf", entryId: "entry-sw2" })).fitsEngine, true);
  });

  it("refuses what is not an extension", async () => {
    const z = path.join(src, "x.zip");
    fs.writeFileSync(z, zip({ "readme.txt": "hi" }));
    await assert.rejects(ext.add({ source: "file", path: z, entryId: "entry-bad" }), /no manifest\.json/);
    const t = path.join(src, "x.txt");
    fs.writeFileSync(t, "plain");
    await assert.rejects(ext.add({ source: "file", path: t, entryId: "entry-bad" }), /choose a \.crx/);
    await assert.rejects(ext.add({ source: "file", path: z, entryId: "../escape" }), /bad extension id/);
  });
});
