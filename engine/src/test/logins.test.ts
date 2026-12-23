/**
 * Saved passwords (logins.ts, nss.ts, keyring.ts, dbus.ts). Every browser
 * folder here is synthetic, made in a temporary HOME, and encrypted by the
 * test itself; the Linux keyring is a GNOME Keyring started for the test on a
 * D-Bus of its own. The person's own browsers, keyring and session bus are
 * never reached: HOME, XDG_* and the bus address point into the temp folder
 * before anything is loaded.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "camou-logins-test-"));
const home = path.join(tmp, "home");
const runtime = path.join(tmp, "run");
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = path.join(home, ".config");
process.env.XDG_DATA_HOME = path.join(home, ".local", "share");
process.env.XDG_RUNTIME_DIR = runtime;
delete process.env.DBUS_SESSION_BUS_ADDRESS;
process.env.CAMOU_DATA_DIR = path.join(tmp, "data");
fs.mkdirSync(process.env.CAMOU_DATA_DIR, { recursive: true });

const logins = await import("../logins.js");
const nss = await import("../nss.js");
const dbus = await import("../dbus.js");
const transfer = await import("../transfer.js");

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Login = import("../logins.js").Login;
const linux = process.platform === "linux";

function login(over: Partial<Login> = {}): Login {
  return {
    url: "https://shop.example/login",
    action: "https://shop.example/session",
    realm: null,
    usernameField: "email",
    passwordField: "pass",
    username: "alice@example.com",
    password: "pässwörd ✓ 1",
    created: 1_700_000_000_000,
    lastUsed: 1_700_000_100_000,
    changed: 1_700_000_050_000,
    timesUsed: 3,
    ...over,
  };
}

const emptyReport = () => ({ imported: 0, skipped: 0, reasons: {} as Record<string, number> });

/** Chromium's AES-128-CBC value (v10 or v11) for a password. */
function cbc(tag: "v10" | "v11", password: string, keyPassword: string, iterations = 1): Buffer {
  const key = pbkdf2Sync(keyPassword, "saltysalt", iterations, 16, "sha1");
  const c = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from(tag), c.update(password, "utf8"), c.final()]);
}

/** A Chrome user data folder in the temp HOME with one profile whose Login Data holds `rows`. */
function chromeSource(root: string, rows: Record<string, unknown>[]) {
  const profile = path.join(root, "Default");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(root, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Person 1" } } } }));
  const db = new DatabaseSync(path.join(profile, "Login Data"));
  db.exec(
    "CREATE TABLE logins (origin_url VARCHAR NOT NULL, action_url VARCHAR, username_element VARCHAR, username_value VARCHAR, password_element VARCHAR, password_value BLOB, signon_realm VARCHAR NOT NULL, date_created INTEGER NOT NULL, blacklisted_by_user INTEGER NOT NULL, scheme INTEGER NOT NULL, times_used INTEGER, federation_url VARCHAR, date_last_used INTEGER NOT NULL DEFAULT 0, date_password_modified INTEGER NOT NULL DEFAULT 0)",
  );
  const insert = db.prepare(
    "INSERT INTO logins (origin_url, action_url, username_element, username_value, password_element, password_value, signon_realm, date_created, blacklisted_by_user, scheme, times_used, federation_url) VALUES (?, ?, 'user', ?, 'pass', ?, ?, ?, ?, ?, 1, ?)",
  );
  for (const r of rows) {
    insert.run(
      String(r.url ?? "https://a.example/login"),
      String(r.action ?? ""),
      String(r.user ?? "u"),
      (r.value as Buffer) ?? Buffer.alloc(0),
      String(r.realm ?? "https://a.example/"),
      // 2023-11-14 in microseconds since 1601
      13_345_000_000_000_000n,
      Number(r.never ?? 0),
      Number(r.scheme ?? 0),
      String(r.federation ?? ""),
    );
  }
  db.close();
}

describe("Chromium sources", { skip: !linux }, () => {
  it("reads v10 values, counts v20, keyring-less v11 and non-web entries, ignores never-save entries", async () => {
    const root = path.join(tmp, "chrome-mixed");
    chromeSource(root, [
      { user: "alice", value: cbc("v10", "secret-1", "peanuts") },
      { user: "bob", value: cbc("v11", "secret-2", "keyring-pw") },
      { user: "carol", value: Buffer.concat([Buffer.from("v20"), randomBytes(40)]) },
      { user: "", value: Buffer.alloc(0), never: 1, url: "https://never.example/" },
      { user: "dan", value: cbc("v10", "secret-4", "peanuts"), url: "android://hash@com.example.app/", realm: "android://hash@com.example.app/" },
      { user: "erin", value: cbc("v10", "secret-5", "peanuts"), url: "https://b.example/", realm: "https://b.example/Members", scheme: 1 },
    ]);
    const report = emptyReport();
    // No session bus here (cleared above): the keyring is "unavailable", so v11 stays unread.
    const got = await logins.readChromium("chrome", root, "Default", report);
    assert.deepEqual(
      got.map((l) => [l.username, l.password, l.realm]),
      [
        ["alice", "secret-1", null],
        ["erin", "secret-5", "Members"],
      ],
    );
    assert.equal(got[0].created, 13_345_000_000_000 - 11_644_473_600_000);
    assert.deepEqual(report, { imported: 0, skipped: 3, reasons: { keyring: 1, v20: 1, unsupported: 1 } });
  });
});

describe("Camouwolf target", { skip: !linux }, () => {
  it("makes Login Data as Chromium does, encrypts as Camouwolf reads (v10, basic store) and replaces the same login", async () => {
    const dir = path.join(tmp, "data", "wolf-target");
    assert.equal(await logins.writeChromium(dir, [login(), login({ url: "https://b.example/", action: "", realm: "Members", username: "x" })]), 2);
    assert.equal(await logins.writeChromium(dir, [login({ password: "new password" })]), 1);
    const db = new DatabaseSync(path.join(dir, "Default", "Login Data"), { readOnly: true });
    const meta = Object.fromEntries((db.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    assert.deepEqual(meta, { version: "43", last_compatible_version: "40" });
    const rows = db.prepare("SELECT origin_url, signon_realm, scheme, username_value, password_value FROM logins ORDER BY id").all() as Record<string, any>[];
    db.close();
    assert.deepEqual(
      rows.map((r) => [r.origin_url, r.signon_realm, r.scheme, r.username_value]),
      [
        ["https://b.example/", "https://b.example/Members", 1, "x"],
        ["https://shop.example/login", "https://shop.example/", 0, "alice@example.com"],
      ],
    );
    // Encrypted with the fixed "peanuts" key, as Chromium's basic store on Linux.
    const value = Buffer.from(rows[1].password_value);
    assert.equal(value.subarray(0, 3).toString(), "v10");
    assert.equal(transfer.decrypt(value, { v10: pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1") }, false), "new password");
    // And read back by the importer as a Chromium source.
    const back = await logins.readChromium("camouwolf", dir, "Default", emptyReport());
    assert.deepEqual(back.map((l) => [l.username, l.password]).sort(), [
      ["alice@example.com", "new password"],
      ["x", "pässwörd ✓ 1"],
    ]);
    assert.ok(logins.hasSaved("camouwolf", dir));
    // Camouwolf fills with the app's prefs as they are: nothing to change.
    assert.deepEqual(logins.managerPrefs("camouwolf", dir), {});
  });
});

describe("Firefox key database and Camoucat target", () => {
  it("makes key4.db and logins.json that read back, keeps one SDR key, updates the same login", () => {
    const dir = path.join(tmp, "data", "cat-target");
    assert.deepEqual(logins.managerPrefs("camoucat", dir), {});
    assert.equal(logins.writeFirefox(dir, [login(), login({ url: "https://b.example/", realm: "Members", username: "x" })]), 2);
    const key = nss.ensureSdrKey(dir);
    assert.equal(key.length, 24);
    assert.equal(logins.writeFirefox(dir, [login({ password: "changed" })]), 1);
    const kdb = new DatabaseSync(path.join(dir, "key4.db"), { readOnly: true });
    assert.equal((kdb.prepare("SELECT count(*) AS n FROM nssPrivate").get() as { n: number }).n, 1, "a second SDR key was made");
    const sigs = (kdb.prepare("SELECT id FROM metaData WHERE id LIKE 'sig_key_%'").all() as { id: string }[]).map((r) => r.id);
    assert.equal(sigs.length, 1);
    assert.match(sigs[0], /^sig_key_[0-9a-f]{8}_00000011$/);
    kdb.close();
    const data = JSON.parse(fs.readFileSync(path.join(dir, "logins.json"), "utf8"));
    assert.equal(data.logins.length, 2);
    assert.deepEqual(
      data.logins.map((l: Record<string, unknown>) => [l.hostname, l.formSubmitURL, l.httpRealm, l.encType]),
      [
        ["https://shop.example", "https://shop.example", null, 1],
        ["https://b.example", null, "Members", 1],
      ],
    );
    assert.ok(!JSON.stringify(data).includes("alice@example.com"), "a username is in logins.json unencrypted");
    const report = emptyReport();
    const back = logins.readFirefox(dir, report);
    assert.deepEqual(
      back.map((l) => [l.url, l.action, l.realm, l.username, l.password]),
      [
        ["https://shop.example/", "https://shop.example/", null, "alice@example.com", "changed"],
        ["https://b.example/", "", "Members", "x", "pässwörd ✓ 1"],
      ],
    );
    assert.equal(report.skipped, 0);
    assert.deepEqual(logins.managerPrefs("camoucat", dir), { "signon.rememberSignons": true, "signon.autofillForms": true });
  });

  it("reports a primary password instead of failing", () => {
    const dir = path.join(tmp, "ff-primary");
    logins.writeFirefox(dir, [login(), login({ username: "b" })]);
    // Another global salt: the empty password no longer opens the password check.
    const db = new DatabaseSync(path.join(dir, "key4.db"));
    db.prepare("UPDATE metaData SET item1 = ? WHERE id = 'password'").run(randomBytes(20));
    db.close();
    assert.throws(() => nss.openKeyDb(path.join(dir, "key4.db")), nss.PrimaryPasswordError);
    const report = emptyReport();
    assert.deepEqual(logins.readFirefox(dir, report), []);
    assert.deepEqual(report, { imported: 0, skipped: 2, reasons: { primary_password: 2 } });
    assert.throws(() => logins.writeFirefox(dir, [login()]), /primary password/);
  });

  it("reads Firefox's Rust store (logins.db) once Firefox has moved the logins there", () => {
    const dir = path.join(tmp, "ff-rust");
    nss.ensureSdrKey(dir);
    // The Rust store's AES key, kept in key4.db under its label as Firefox keeps it.
    const aes = randomBytes(32);
    const kfile = path.join(dir, "key4.db");
    const passKey = nss.openKeyDb(kfile).key;
    const kdb = new DatabaseSync(kfile);
    kdb.prepare("INSERT INTO nssPrivate (id, a0, a3, a11, a100) VALUES (77, ?, ?, ?, ?)").run(Buffer.from("00000004", "hex"), Buffer.from("as-logins-key"), nss.pbeEncrypt(aes, passKey), Buffer.from("0000001f", "hex"));
    kdb.close();
    const jwe = (fields: object) => {
      const header = Buffer.from(JSON.stringify({ alg: "dir", enc: "A256GCM" })).toString("base64url");
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", aes, iv);
      c.setAAD(Buffer.from(header));
      const body = Buffer.concat([c.update(JSON.stringify(fields)), c.final()]);
      return [header, "", iv.toString("base64url"), body.toString("base64url"), c.getAuthTag().toString("base64url")].join(".");
    };
    const db = new DatabaseSync(path.join(dir, "logins.db"));
    const cols =
      "id INTEGER PRIMARY KEY, origin TEXT NOT NULL, httpRealm TEXT, formActionOrigin TEXT, usernameField TEXT, passwordField TEXT, timesUsed INTEGER NOT NULL DEFAULT 0, timeCreated INTEGER NOT NULL, timeLastUsed INTEGER, timePasswordChanged INTEGER NOT NULL, secFields TEXT, guid TEXT NOT NULL UNIQUE";
    db.exec(`CREATE TABLE loginsL (${cols}, local_modified INTEGER, is_deleted TINYINT NOT NULL DEFAULT 0, sync_status TINYINT NOT NULL DEFAULT 0)`);
    db.exec(`CREATE TABLE loginsM (${cols}, server_modified INTEGER NOT NULL, is_overridden TINYINT NOT NULL DEFAULT 0, enc_unknown_fields TEXT)`);
    const ins = db.prepare(
      "INSERT INTO loginsL (origin, httpRealm, formActionOrigin, usernameField, passwordField, timeCreated, timePasswordChanged, secFields, guid, is_deleted) VALUES (?, NULL, ?, 'u', 'p', 1, 1, ?, ?, ?)",
    );
    ins.run("https://rust.example", "https://rust.example", jwe({ u: "rusty", p: "from-rust" }), "{g1}", 0);
    ins.run("https://gone.example", "", jwe({ u: "gone", p: "deleted" }), "{g2}", 1);
    ins.run("https://bad.example", "", "not.a.jwe", "{g3}", 0);
    db.close();
    fs.writeFileSync(path.join(dir, "prefs.js"), 'user_pref("signon.storage.rust.active", true);\n');
    const report = emptyReport();
    const got = logins.readFirefox(dir, report);
    assert.deepEqual(got.map((l) => [l.url, l.username, l.password]), [["https://rust.example/", "rusty", "from-rust"]]);
    assert.deepEqual(report.reasons, { undecryptable: 1 });
    assert.ok(logins.hasSaved("camoucat", dir));
    // Such a profile no longer reads logins.json: writing there would lose the passwords.
    assert.throws(() => logins.writeFirefox(dir, [login()]), /new profile/);
  });
});

describe("import from a browser on this machine", { skip: !linux }, () => {
  it("only takes sources the listing gives, and writes into the new profile's folder only", async () => {
    chromeSource(path.join(home, ".config", "google-chrome"), [
      { user: "alice", value: cbc("v10", "pw-a", "peanuts"), url: "https://a.example/login", realm: "https://a.example/" },
      { user: "zed", value: Buffer.concat([Buffer.from("v20"), randomBytes(30)]) },
    ]);
    const src = transfer.sources().find((s) => s.browser === "chrome");
    assert.ok(src?.logins, "the Chrome profile is not listed with its passwords");
    await assert.rejects(logins.importSource({ key: "chrome|/etc|Default", engine: "camouwolf", dir: path.join(tmp, "data", "x") }), /not found/);
    await assert.rejects(logins.importSource({ key: src.key, engine: "camouwolf", dir: path.join(tmp, "elsewhere") }), /outside/);
    for (const engine of ["camouwolf", "camoucat"] as const) {
      const dir = path.join(tmp, "data", `new-${engine}`);
      const r = await logins.importSource({ key: src.key, engine, dir });
      assert.deepEqual(r, { imported: 1, skipped: 1, reasons: { v20: 1 } });
      assert.ok(logins.hasSaved(engine, dir));
      // Counts only: no password crosses to the app.
      assert.ok(!JSON.stringify(r).includes("pw-a"));
    }
  });
});

/* ------------------------------------------------------------ the Linux keyring, isolated */

const have = (cmd: string) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
const keyringSkip = !linux ? "Linux only" : !have("gnome-keyring-daemon") || !have("dbus-run-session") ? "needs gnome-keyring-daemon and dbus-run-session" : false;

describe("D-Bus messages", () => {
  it("round-trip the types the keyring calls use", () => {
    const msg = dbus.encodeCall(7, {
      destination: "org.example",
      path: "/a/b",
      interface: "org.example.I",
      member: "M",
      signature: "a{sv}(oayays)bxao",
      body: [[["k", ["s", "v"]], ["n", ["a{ss}", [["x", "y"]]]]], ["/s", Buffer.from([]), Buffer.from("secret"), "text/plain"], true, -5n, ["/o1", "/o2"]],
    });
    const got = dbus.decodeMessage(Buffer.concat([msg, Buffer.from("trailing")]));
    assert.ok(got);
    assert.equal(got.size, msg.length);
    assert.deepEqual(got.message.body, [
      [
        ["k", ["s", "v"]],
        ["n", ["a{ss}", [["x", "y"]]]],
      ],
      ["/s", Buffer.from([]), Buffer.from("secret"), "text/plain"],
      true,
      -5n,
      ["/o1", "/o2"],
    ]);
    assert.equal(dbus.decodeMessage(msg.subarray(0, msg.length - 1)), null, "a part of a message is not a message");
    assert.deepEqual(dbus.splitTypes("a{sv}(oayays)bs"), ["a{sv}", "(oayays)", "b", "s"]);
    assert.equal(dbus.sessionBusPath({ DBUS_SESSION_BUS_ADDRESS: "unix:abstract=/tmp/dbus-x,guid=1" }), "\0/tmp/dbus-x");
    assert.equal(dbus.sessionBusPath({ DBUS_SESSION_BUS_ADDRESS: "tcp:host=x;unix:path=/run/user/1/bus" }), "/run/user/1/bus");
  });
});

describe("v11 passwords with the key from a GNOME Keyring of the test's own", { skip: keyringSkip }, () => {
  it("reads them while the keyring is open, and says the keyring is locked when it is not", () => {
    const kr = path.join(tmp, "kr");
    const krHome = path.join(kr, "home");
    const krRun = path.join(kr, "run");
    fs.mkdirSync(krHome, { recursive: true });
    fs.mkdirSync(krRun, { recursive: true, mode: 0o700 });
    const safe = "Zm9vYmFyU2FmZVN0b3JhZ2U=";
    const open = path.join(krHome, ".config", "google-chrome");
    const locked = path.join(krHome, ".config", "google-chrome-locked");
    for (const root of [open, locked]) chromeSource(root, [{ user: "v11user", value: cbc("v11", "from-keyring", safe), url: "https://k.example/", realm: "https://k.example/" }]);
    const helper = path.join(kr, "helper.mjs");
    const here = path.dirname(fileURLToPath(import.meta.url));
    fs.writeFileSync(
      helper,
      `
import { spawn } from "node:child_process";
const { Bus } = await import(${JSON.stringify(path.join(here, "..", "dbus.js"))});
const logins = await import(${JSON.stringify(path.join(here, "..", "logins.js"))});
const daemon = spawn("gnome-keyring-daemon", ["--unlock", "--foreground", "--components=secrets"], { stdio: ["pipe", "ignore", "ignore"] });
daemon.stdin.end("test-keyring-password");
const out = {};
try {
  const bus = await Bus.session();
  const DBUS = ["org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus"];
  for (let i = 0; i < 100 && !(await bus.call(...DBUS, "NameHasOwner", "s", ["org.freedesktop.secrets"]))[0]; i++) await new Promise((r) => setTimeout(r, 100));
  const SS = ["org.freedesktop.secrets", "/org/freedesktop/secrets", "org.freedesktop.Secret.Service"];
  const [, session] = await bus.call(...SS, "OpenSession", "sv", ["plain", ["s", ""]]);
  await bus.call("org.freedesktop.secrets", "/org/freedesktop/secrets/aliases/default", "org.freedesktop.Secret.Collection", "CreateItem", "a{sv}(oayays)b", [
    [["org.freedesktop.Secret.Item.Label", ["s", "Chrome Safe Storage"]], ["org.freedesktop.Secret.Item.Attributes", ["a{ss}", [["application", "chrome"], ["xdg:schema", "chrome_libsecret_os_crypt_password_v2"]]]]],
    [session, Buffer.alloc(0), Buffer.from(${JSON.stringify(safe)}), "text/plain"],
    true,
  ]);
  const report = () => ({ imported: 0, skipped: 0, reasons: {} });
  const r1 = report();
  out.open = { logins: (await logins.readChromium("chrome", ${JSON.stringify(open)}, "Default", r1)).map((l) => [l.username, l.password]), report: r1 };
  await bus.call(...SS, "Lock", "ao", [["/org/freedesktop/secrets/collection/login"]]);
  const r2 = report();
  out.locked = { logins: (await logins.readChromium("chrome", ${JSON.stringify(locked)}, "Default", r2)).length, report: r2 };
  bus.close();
} catch (e) {
  out.error = String(e && e.stack || e);
} finally {
  daemon.kill();
}
console.log(JSON.stringify(out));
process.exit(0);
`,
    );
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: krHome, XDG_RUNTIME_DIR: krRun, XDG_DATA_HOME: path.join(krHome, ".local", "share"), XDG_CONFIG_HOME: path.join(krHome, ".config"), CAMOU_DATA_DIR: path.join(kr, "data") };
    // No display and no session of the person's: the unlock prompt has nowhere to appear.
    const stdout = execFileSync("dbus-run-session", ["--", process.execPath, helper], { env, timeout: 90_000, encoding: "utf8" });
    const out = JSON.parse(stdout.trim().split("\n").pop()!);
    assert.equal(out.error, undefined, out.error);
    assert.deepEqual(out.open, { logins: [["v11user", "from-keyring"]], report: { imported: 0, skipped: 0, reasons: {} } });
    assert.deepEqual(out.locked, { logins: 0, report: { imported: 0, skipped: 1, reasons: { keyring_locked: 1 } } });
  });
});
