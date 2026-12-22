// PLAN item 29 in the real app with real browsers: a profile password locks
// the profile's secrets (secrets.enc) and, with "encrypt data", its browser
// data while closed (data.sealed). A launch needs the password; a wrong one
// is refused; what a page stored survives the encrypt/decrypt round trips,
// a clone, a password change, quitting the app while it runs, a crash and a
// restart.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { webServer } from "./harness.mjs";
import {
  crash,
  errorOf,
  filesContaining,
  filesUnder,
  profileDir,
  quitGracefully,
  readJson,
  readSiteData,
  reopen,
  restart,
  SQLITE_MAGIC,
  start,
  waitUntil,
  withProfile,
  writeSiteData,
} from "./profiles-lib.mjs";

let app;
let web;
const made = {};

before(async () => {
  app = await start({ name: "profiles-lock", settings: { language: "en" } });
  web = await webServer();
});

after(async () => {
  await web?.close();
  await app?.stop();
});

const view = async (id) => (await app.invoke("profiles_list")).find((p) => p.id === id);
const dirOf = (id) => profileDir(app, id);
const expectData = (token) => ({ cookie: token, local: token, idb: token });

/** The data folder is gone and data.sealed holds nothing readable. */
function assertSealedOnDisk(id, token, what) {
  const dir = dirOf(id);
  assert.ok(!fs.existsSync(path.join(dir, "data")), `${what}: the browser data folder is on disk in plain while the profile is closed`);
  const sealed = path.join(dir, "data.sealed");
  assert.ok(fs.existsSync(sealed), `${what}: no data.sealed`);
  const bytes = fs.readFileSync(sealed);
  assert.ok(bytes.length > 10_000, `${what}: data.sealed is only ${bytes.length} bytes`);
  assert.equal(bytes.subarray(0, 8).toString("latin1"), "CAMOUSEA", `${what}: data.sealed lacks its header`);
  assert.ok(!bytes.includes(SQLITE_MAGIC), `${what}: data.sealed contains a plain SQLite database`);
  assert.ok(!bytes.includes(Buffer.from("PK\x03\x04", "latin1")), `${what}: data.sealed contains a plain zip entry`);
  assert.deepEqual(filesContaining(dir, token), [], `${what}: a value the page stored is readable in the profile folder`);
  assert.deepEqual(filesUnder(path.join(app.data, "tmp")).filter((f) => /seal/.test(f)), [], `${what}: decrypted copies left in the temp folder`);
}

for (const engine of ["camoucat", "camouwolf"]) {
  describe(`a ${engine} profile with a password and encrypted data`, { timeout: 600_000 }, () => {
    const token = `tok${crypto.randomBytes(6).toString("hex")}`;
    const account = `acct${crypto.randomBytes(5).toString("hex")}@example.com`;
    const password = `pw-${engine}-${crypto.randomBytes(3).toString("hex")}`;
    let id;

    it("keeps its notes, start pages and 2FA in secrets.enc, not in profile.json", async () => {
      const r = await app.invoke("profiles_create", {
        input: {
          settings: { engine, name: `Locked ${engine}`, notes: `<p>locked note ${token}</p>`, startUrls: [`${web.url}/start-${token}`] },
          count: 1,
          password,
          passwordHint: "the usual one",
          encryptData: true,
        },
      });
      assert.equal(r.ids.length, 1, `create failed: ${r.error}`);
      id = r.ids[0];
      made[engine] = { id, token, account, password };
      await app.invoke("profiles_totp_add", { id, input: "JBSWY3DPEHPK3PXP", label: account });
      const v = await view(id);
      assert.equal(v.locked, true);
      assert.equal(v.sealed, false, "a profile just made with a password should be open in this session");
      assert.deepEqual(v.lock, { hint: "the usual one", encryptData: true });
      assert.equal(v.notes, `<p>locked note ${token}</p>`);
      const raw = fs.readFileSync(path.join(dirOf(id), "profile.json"), "utf8");
      assert.ok(!raw.includes(token) && !raw.includes(account), "profile.json of a locked profile holds its notes, start pages or 2FA in plain");
      const disk = JSON.parse(raw);
      assert.equal(disk.notes, "");
      assert.deepEqual(disk.totp, []);
      assert.deepEqual(disk.startUrls, []);
      assert.ok(disk.lock?.salt && disk.lock?.check, "no salt and check for the password");
      const enc = fs.readFileSync(path.join(dirOf(id), "secrets.enc"));
      assert.ok(!enc.includes(Buffer.from(token)) && !enc.includes(Buffer.from(account)), "secrets.enc is not encrypted");
    });

    it("opens with its start page; after closing, its browser data is encrypted on disk", async () => {
      await withProfile(app, id, async ({ page }) => {
        await waitUntil(() => web.requests.some((q) => q.url === `/start-${token}`), "the start page (kept encrypted) to load", 20_000);
        await page.goto(`${web.url}/site`);
        await writeSiteData(page, token);
        assert.deepEqual(await readSiteData(page), expectData(token));
        assert.ok(fs.existsSync(path.join(dirOf(id), "data")), "no data folder while the browser runs");
        assert.ok(!fs.existsSync(path.join(dirOf(id), "data.sealed")), "data.sealed is still there while the browser runs");
      });
      assertSealedOnDisk(id, token, "after the first close");
      assert.equal((await view(id)).dataSealed, true);
    });

    it("refuses to open while locked and refuses a wrong password", async () => {
      await app.invoke("profiles_lock", { ids: [id] });
      const v = await view(id);
      assert.equal(v.sealed, true);
      assert.equal(v.notes, "", "a locked profile shows its notes");
      assert.deepEqual(v.totp, []);
      assert.deepEqual(v.startUrls, []);
      assert.match(await errorOf(app.api("POST", `/api/v1/profiles/${id}/start`, {}), "opening a locked profile"), /locked/);
      assert.match(await errorOf(app.invoke("profiles_totp_codes", { id })), /\[locked\]/);
      assert.match(await errorOf(app.invoke("profiles_unlock", { id, password: `${password}x` })), /\[wrong_password\]/);
      assert.match(await errorOf(app.invoke("profiles_unlock", { id, password: "" })), /\[password_required\]/);
      assert.equal((await view(id)).sealed, true, "a wrong password unlocked the profile");
      assert.ok(!fs.existsSync(path.join(dirOf(id), "data")), "a refused launch left the data decrypted");
    });

    it("keeps its 2FA account names out of sight while locked", async () => {
      assert.equal((await view(id)).sealed, true);
      const shown = JSON.stringify(await app.invoke("profiles_history", { id, limit: 100 }));
      const onDisk = filesContaining(dirOf(id), account);
      assert.ok(
        !shown.includes(account) && onDisk.length === 0,
        `the 2FA label “${account}” of a locked profile is readable without its password: in its History ${shown.includes(account)}, in files ${JSON.stringify(onDisk)}`,
      );
    });

    it("opens with the right password, and the page's cookie, localStorage and IndexedDB are all there", async () => {
      const v = await app.invoke("profiles_unlock", { id, password });
      assert.equal(v.sealed, false);
      assert.equal(v.notes, `<p>locked note ${token}</p>`, "unlocking did not bring the notes back");
      assert.deepEqual(v.totp.map((t) => t.label), [account]);
      await withProfile(app, id, async ({ page }) => {
        await page.goto(`${web.url}/site`);
        assert.deepEqual(await readSiteData(page), expectData(token), "data lost through encrypt and decrypt");
      });
      assertSealedOnDisk(id, token, "after the second close");
    });

    it("a clone with its data keeps the password and the data", async () => {
      const r = await app.invoke("profiles_clone", { input: { id, count: 1, namePattern: "", copyData: true, newFingerprint: true } });
      assert.equal(r.ids.length, 1, `clone failed: ${r.error}`);
      const c = await view(r.ids[0]);
      assert.equal(c.locked, true, "the clone of a locked profile has no password");
      assert.ok(fs.existsSync(path.join(dirOf(c.id), "data.sealed")), "the clone did not get the encrypted data");
      assert.ok(!fs.existsSync(path.join(dirOf(c.id), "data")), "the clone's data is in plain");
      await withProfile(app, c.id, async ({ page }) => {
        await page.goto(`${web.url}/site`);
        assert.deepEqual(await readSiteData(page), expectData(token), "the clone lost the browser data");
      });
      await app.invoke("profiles_lock", { ids: [c.id] });
      const back = await app.invoke("profiles_unlock", { id: c.id, password });
      assert.equal(back.sealed, false, "the clone does not open with the original's password");
    });

    it("changing the password re-encrypts: the old password is refused, the new one opens the data", async () => {
      const next = `${password}-new`;
      await app.invoke("profiles_set_password", { input: { id, current: password, password: next, hint: "", encryptData: true } });
      made[engine].password = next;
      await app.invoke("profiles_lock", { ids: [id] });
      assert.match(await errorOf(app.invoke("profiles_unlock", { id, password })), /\[wrong_password\]/, "the old password still works");
      await app.invoke("profiles_unlock", { id, password: next });
      await withProfile(app, id, async ({ page }) => {
        await page.goto(`${web.url}/site`);
        assert.deepEqual(await readSiteData(page), expectData(token), "data lost when the password changed");
      });
      assertSealedOnDisk(id, token, "after the password change");
    });
  });
}

describe("encrypted profiles across quitting, a crash and a restart", { timeout: 900_000 }, () => {
  it("quitting the app while an encrypted profile is open encrypts its data before the app exits", async () => {
    const m = made.camoucat;
    assert.ok(m, "the camoucat profile was not made");
    await app.launch(m.id);
    await quitGracefully(app);
    assertSealedOnDisk(m.id, m.token, "after quitting the app with the profile open");
    await reopen(app);
    assert.equal((await view(m.id)).sealed, true);
  });

  it("after a crash the data left decrypted is encrypted again at the next unlock, and is intact", async () => {
    const m = made.camouwolf;
    assert.ok(m, "the camouwolf profile was not made");
    await app.invoke("profiles_unlock", { id: m.id, password: m.password });
    await app.launch(m.id);
    await crash(app);
    // Without the password nothing can encrypt it before then (by design).
    assert.ok(fs.existsSync(path.join(dirOf(m.id), "data")), "expected the crash to leave the data folder");
    await reopen(app);
    assert.equal((await view(m.id)).sealed, true);
    await app.invoke("profiles_unlock", { id: m.id, password: m.password });
    await waitUntil(() => !fs.existsSync(path.join(dirOf(m.id), "data")), "the leftover data to be encrypted after the unlock", 60_000);
    assertSealedOnDisk(m.id, m.token, "after the unlock that follows a crash");
    await withProfile(app, m.id, async ({ page }) => {
      await page.goto(`${web.url}/site`);
      assert.deepEqual(await readSiteData(page), expectData(m.token), "data lost after a crash");
    });
  });

  it("after a restart every locked profile asks for its password again, and still opens with it", async () => {
    await restart(app);
    for (const engine of ["camoucat", "camouwolf"]) {
      const m = made[engine];
      if (!m) continue;
      const v = await view(m.id);
      assert.equal(v.sealed, true, `${engine}: unlocked after a restart without the password`);
      assert.match(await errorOf(app.api("POST", `/api/v1/profiles/${m.id}/start`, {})), /locked/);
      await app.invoke("profiles_unlock", { id: m.id, password: m.password });
      await withProfile(app, m.id, async ({ page }) => {
        await page.goto(`${web.url}/site`);
        assert.deepEqual(await readSiteData(page), expectData(m.token), `${engine}: data lost after a restart`);
      });
      assertSealedOnDisk(m.id, m.token, `${engine}: after a restart and a run`);
    }
  });

  it("removing the password decrypts the data back into a plain folder and drops secrets.enc", async () => {
    const m = made.camouwolf ?? made.camoucat;
    assert.ok(m);
    await app.invoke("profiles_set_password", { input: { id: m.id, current: m.password, password: null, hint: "", encryptData: false } });
    const dir = dirOf(m.id);
    assert.ok(!fs.existsSync(path.join(dir, "data.sealed")), "data.sealed left after removing the password");
    assert.ok(!fs.existsSync(path.join(dir, "secrets.enc")), "secrets.enc left after removing the password");
    assert.ok(filesUnder(path.join(dir, "data")).length > 5, "the browser data did not come back as a folder");
    const v = await view(m.id);
    assert.equal(v.locked, false);
    assert.equal(v.notes, `<p>locked note ${m.token}</p>`);
    assert.match(readJson(path.join(dir, "profile.json")).notes, /^vault1:/, "without a password the notes must still be sealed with the vault");
    await withProfile(app, m.id, async ({ page }) => {
      await page.goto(`${web.url}/site`);
      assert.deepEqual(await readSiteData(page), expectData(m.token), "data lost when the password was removed");
    });
  });
});
