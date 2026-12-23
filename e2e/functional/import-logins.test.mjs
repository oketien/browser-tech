// Saved passwords imported from browsers on this machine (PLAN M2): Chrome
// (v10 and v11 values, the v11 key in the Linux keyring), Brave without its
// keyring entry, and Firefox (the Rust store a real Camoucat run leaves), into
// Camouwolf and Camoucat. The new profile must fill the login form of a local
// page with the source's username and password.
//
// Everything is synthetic and stays in the sandbox: the browser folders are
// made in the sandbox's HOME and encrypted here; the keyring is a GNOME
// Keyring started on the sandbox's own D-Bus session with a test password
// (it replaces whatever the session bus started there). The person's own
// browsers, keyring and session bus are never touched.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { root, webServer } from "./harness.mjs";
import { filesContaining, profileDir, start, waitUntil, withProfile } from "./profiles-lib.mjs";

/** The engine's own small D-Bus client (engine/dist), to set the sandbox's keyring up. */
const { Bus } = await import(pathToFileURL(path.join(root, "engine", "dist", "dbus.js")).href);

let app;
let web;
let keyringDaemon;
let keyringRun;
const token = () => crypto.randomBytes(5).toString("hex");
/** The "Chrome Safe Storage" password the keyring holds: v11 values are encrypted with a key from it. */
const SAFE_STORAGE = `safe-${token()}`;
const pw = { v11: `v11-pässwörd-${token()}`, v10: `v10 pass ${token()}`, brave: `brave-${token()}` };

before(async () => {
  app = await start({ name: "import-logins", settings: { language: "en" } });
  web = await webServer({
    "/login": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        '<!doctype html><title>Sign in</title><form method="post" action="/session"><input id="user" name="user" autocomplete="username"><input id="pass" name="pass" type="password" autocomplete="current-password"><button>Sign in</button></form>',
      );
    },
  });
});

after(async () => {
  keyringDaemon?.kill();
  await web?.close();
  await app?.stop();
  // Any keyring daemon of this sandbox (the session bus may have started one before ours replaced it).
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      const env = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
      if (/gnome-keyring/.test(fs.readlinkSync(`/proc/${pid}/exe`)) && app?.work && env.includes(app.work)) process.kill(Number(pid), "SIGKILL");
    } catch {
      /* gone, or not ours */
    }
  }
  if (keyringRun) fs.rmSync(keyringRun, { recursive: true, force: true });
});

/* ------------------------------------------------------------ the sandbox's keyring */

/** The D-Bus session address the app (and so its engine) uses. */
function appBusAddress() {
  for (const pid of app.appPids()) {
    const m = /(?:^|\0)DBUS_SESSION_BUS_ADDRESS=([^\0]+)/.exec(fs.readFileSync(`/proc/${pid}/environ`, "utf8"));
    if (m) return m[1];
  }
  throw new Error("the app's D-Bus session address was not found");
}

/** A GNOME Keyring on the app's session bus, its login keyring unlocked with a test password, holding Chrome's Safe Storage secret. */
async function startKeyring() {
  const address = appBusAddress();
  keyringRun = fs.mkdtempSync(path.join(app.work, "keyring-run-"));
  fs.chmodSync(keyringRun, 0o700);
  const env = {
    PATH: process.env.PATH,
    HOME: app.home,
    XDG_DATA_HOME: path.join(app.home, ".local", "share"),
    XDG_RUNTIME_DIR: keyringRun,
    DBUS_SESSION_BUS_ADDRESS: address,
  };
  // A login keyring left by a daemon the session bus started (another password) would stay locked: ours makes a new one.
  fs.rmSync(path.join(env.XDG_DATA_HOME, "keyrings"), { recursive: true, force: true });
  keyringDaemon = spawn("gnome-keyring-daemon", ["--replace", "--unlock", "--foreground", "--components=secrets"], { env, stdio: ["pipe", "ignore", "ignore"] });
  keyringDaemon.stdin.end("test-keyring-password");
  const saved = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.DBUS_SESSION_BUS_ADDRESS = address;
  let bus;
  try {
    bus = await Bus.session();
  } finally {
    if (saved === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
    else process.env.DBUS_SESSION_BUS_ADDRESS = saved;
  }
  try {
    const DBUS = ["org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus"];
    await waitUntil(
      async () => {
        try {
          return (await bus.call(...DBUS, "GetConnectionUnixProcessID", "s", ["org.freedesktop.secrets"]))[0] === keyringDaemon.pid;
        } catch {
          return false;
        }
      },
      "the test keyring on the sandbox's bus",
      20_000,
    );
    const SS = ["org.freedesktop.secrets", "/org/freedesktop/secrets", "org.freedesktop.Secret.Service"];
    const [, session] = await bus.call(...SS, "OpenSession", "sv", ["plain", ["s", ""]]);
    await bus.call("org.freedesktop.secrets", "/org/freedesktop/secrets/aliases/default", "org.freedesktop.Secret.Collection", "CreateItem", "a{sv}(oayays)b", [
      [
        ["org.freedesktop.Secret.Item.Label", ["s", "Chrome Safe Storage"]],
        ["org.freedesktop.Secret.Item.Attributes", ["a{ss}", [["application", "chrome"], ["xdg:schema", "chrome_libsecret_os_crypt_password_v2"]]]],
      ],
      [session, Buffer.alloc(0), Buffer.from(SAFE_STORAGE), "text/plain"],
      true,
    ]);
  } finally {
    bus.close();
  }
}

/* ------------------------------------------------------------ synthetic source browsers */

/** Chromium's AES-128-CBC value (v10: the fixed "peanuts" key; v11: the keyring's password). */
function encrypt(tag, password, keyPassword) {
  const key = crypto.pbkdf2Sync(keyPassword, "saltysalt", 1, 16, "sha1");
  const c = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from(tag), c.update(password, "utf8"), c.final()]);
}

/** A Chromium-family user data folder with one profile and these saved passwords. */
function chromiumSource(userDataDir, rows) {
  const dir = path.join(userDataDir, "Default");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(userDataDir, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Person 1" } } } }));
  const db = new DatabaseSync(path.join(dir, "Login Data"));
  db.exec(
    "CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR); INSERT INTO meta VALUES ('version', '43'), ('last_compatible_version', '40');" +
      "CREATE TABLE logins (origin_url VARCHAR NOT NULL, action_url VARCHAR, username_element VARCHAR, username_value VARCHAR, password_element VARCHAR, password_value BLOB, submit_element VARCHAR, signon_realm VARCHAR NOT NULL, date_created INTEGER NOT NULL, blacklisted_by_user INTEGER NOT NULL, scheme INTEGER NOT NULL, password_type INTEGER, times_used INTEGER, form_data BLOB, display_name VARCHAR, icon_url VARCHAR, federation_url VARCHAR, skip_zero_click INTEGER, generation_upload_status INTEGER, possible_username_pairs BLOB, id INTEGER PRIMARY KEY AUTOINCREMENT, date_last_used INTEGER NOT NULL DEFAULT 0, moving_blocked_for BLOB, date_password_modified INTEGER NOT NULL DEFAULT 0)",
  );
  const now = (BigInt(Date.now()) + 11644473600000n) * 1000n;
  const ins = db.prepare(
    "INSERT INTO logins (origin_url, action_url, username_element, username_value, password_element, password_value, submit_element, signon_realm, date_created, blacklisted_by_user, scheme, times_used) VALUES (?, ?, 'user', ?, 'pass', ?, '', ?, ?, 0, 0, 1)",
  );
  for (const r of rows) ins.run(r.url, r.action ?? "", r.username, r.value, r.realm, now);
  db.close();
}

/** The login form's values after the page loaded and the person clicked it (Chromium shows filled values to scripts only then). */
async function filled(page, url) {
  await page.goto(url);
  await page.waitForSelector("#pass");
  let values = ["", ""];
  await waitUntil(
    async () => {
      await page.mouse.click(5, 200);
      values = await page.evaluate(() => [document.getElementById("user").value, document.getElementById("pass").value]);
      return values[1] !== "";
    },
    `the saved password to be filled on ${url}`,
    20_000,
    500,
  ).catch(() => undefined);
  return values;
}

const site = (host) => web.url.replace("127.0.0.1", host);

/* ------------------------------------------------------------ the tests */

describe("saved passwords from browsers on this machine (M2)", { timeout: 1_500_000 }, () => {
  let sources;
  const made = {};

  it("lists Chrome and Brave with their saved passwords", async () => {
    await startKeyring();
    chromiumSource(path.join(app.home, ".config", "google-chrome"), [
      { url: `${site("127.0.0.1")}/login`, action: `${site("127.0.0.1")}/session`, realm: `${site("127.0.0.1")}/`, username: "v11-user@example.com", value: encrypt("v11", pw.v11, SAFE_STORAGE) },
      { url: `${site("localhost")}/login`, realm: `${site("localhost")}/`, username: "v10-user", value: encrypt("v10", pw.v10, "peanuts") },
      // Chrome 127+ on Windows (app-bound) and an Android app's login: counted, not imported.
      { url: "https://bound.example/", realm: "https://bound.example/", username: "bound", value: Buffer.concat([Buffer.from("v20"), crypto.randomBytes(60)]) },
      { url: "android://hash@com.example.app/", realm: "android://hash@com.example.app/", username: "app", value: encrypt("v10", "app-pass", "peanuts") },
    ]);
    // Brave's v11 key is not in the keyring.
    chromiumSource(path.join(app.home, ".config", "BraveSoftware", "Brave-Browser"), [
      { url: `${site("127.0.0.1")}/login`, realm: `${site("127.0.0.1")}/`, username: "brave-user", value: encrypt("v11", pw.brave, "brave-key-not-in-keyring") },
    ]);
    sources = await app.invoke("profiles_import_sources");
    for (const s of sources) assert.ok(s.dir.startsWith(app.home), `a source outside the sandbox: ${s.dir}`);
    const chrome = sources.find((s) => s.browser === "chrome");
    const brave = sources.find((s) => s.browser === "brave");
    assert.ok(chrome?.logins && brave?.logins, `sources: ${JSON.stringify(sources)}`);
  });

  for (const engine of ["camouwolf", "camoucat"]) {
    it(`Chrome → ${engine}: imports v10 and v11 (keyring) passwords, counts the rest, and the new profile fills the login form`, async () => {
      const chrome = sources?.find((s) => s.browser === "chrome");
      assert.ok(chrome, "no Chrome source");
      const r = await app.invoke("profiles_import_browsers", { input: { keys: [chrome.key], engine, cookies: false, bookmarks: false, logins: true, groupId: null, tags: [] } });
      const res = r.results[0];
      assert.ok(res.id, `import failed: ${JSON.stringify(res)}`);
      assert.equal(res.loginsError, undefined, res.loginsError);
      assert.deepEqual([res.logins, res.loginsSkipped, res.loginsReasons], [2, 2, { v20: 1, unsupported: 1 }]);
      // Only counts come back, and nothing in the app's folders holds a password in the clear.
      for (const p of Object.values(pw)) {
        assert.ok(!JSON.stringify(r).includes(p), "a password came back to the window");
        assert.deepEqual(filesContaining(path.join(app.data, "profiles"), p), [], "a password is stored in the clear");
      }
      // The import always leaves its queue for the next launch (here empty: no cookies or bookmarks were asked for);
      // the passwords must not be in it.
      const queue = path.join(profileDir(app, res.id), "data", "camou-import.json");
      if (fs.existsSync(queue)) {
        const queued = JSON.parse(fs.readFileSync(queue, "utf8"));
        assert.deepEqual(Object.keys(queued).sort(), ["bookmarks", "cookies"], "the import queue holds more than cookies and bookmarks");
        assert.deepEqual([queued.cookies.length, queued.bookmarks.length], [0, 0]);
      }
      const history = fs.readFileSync(path.join(profileDir(app, res.id), "history.jsonl"), "utf8");
      assert.match(history, /"logins":2/);
      made[engine] = res.id;
      await withProfile(app, res.id, async ({ page }) => {
        assert.deepEqual(await filled(page, `${site("127.0.0.1")}/login`), ["v11-user@example.com", pw.v11], "the v11 login was not filled");
        assert.deepEqual(await filled(page, `${site("localhost")}/login`), ["v10-user", pw.v10], "the v10 login was not filled");
      });
    });
  }

  it("Brave without its keyring entry: nothing imported, the reason is the keyring", async () => {
    const brave = sources?.find((s) => s.browser === "brave");
    const r = await app.invoke("profiles_import_browsers", { input: { keys: [brave.key], engine: "auto", cookies: true, bookmarks: true, logins: true, groupId: null, tags: [] } });
    const res = r.results[0];
    assert.ok(res.id, JSON.stringify(res));
    assert.deepEqual([res.logins, res.loginsSkipped, res.loginsReasons], [0, 1, { keyring: 1 }]);
  });

  it("Firefox (the Rust store a Camoucat run leaves) → Camouwolf and Camoucat", async () => {
    assert.ok(made.camoucat, "no Camoucat profile from the Chrome import");
    // A real Firefox profile folder: the Camoucat profile after its run, which moved the logins to logins.db.
    const ffRoot = path.join(app.home, ".mozilla", "firefox");
    const ffDir = path.join(ffRoot, "abcd1234.default-release");
    fs.cpSync(path.join(profileDir(app, made.camoucat), "data"), ffDir, { recursive: true, filter: (src) => !/[/\\](lock|\.parentlock)$/.test(src) });
    assert.ok(fs.existsSync(path.join(ffDir, "logins.db")), "Camoucat did not keep its logins in logins.db");
    fs.writeFileSync(path.join(ffRoot, "profiles.ini"), "[Profile0]\nName=default-release\nIsRelative=1\nPath=abcd1234.default-release\nDefault=1\n");
    const firefox = (await app.invoke("profiles_import_sources")).find((s) => s.browser === "firefox");
    assert.ok(firefox?.logins, "the Firefox profile is not listed with its passwords");
    for (const engine of ["camouwolf", "camoucat"]) {
      const r = await app.invoke("profiles_import_browsers", { input: { keys: [firefox.key], engine, cookies: false, bookmarks: false, logins: true, groupId: null, tags: [] } });
      const res = r.results[0];
      assert.ok(res.id, JSON.stringify(res));
      assert.deepEqual([res.logins, res.loginsSkipped], [2, 0], `${engine}: ${JSON.stringify(res)}`);
      await withProfile(app, res.id, async ({ page }) => {
        assert.deepEqual(await filled(page, `${site("127.0.0.1")}/login`), ["v11-user@example.com", pw.v11], `${engine}: the login from Firefox was not filled`);
      });
    }
    // Nothing secret in the app's logs either.
    for (const p of Object.values(pw)) assert.deepEqual(filesContaining(path.join(app.data, "logs"), p), [], "a password is in the logs");
  });
});
