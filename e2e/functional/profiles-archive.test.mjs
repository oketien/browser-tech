// PLAN item 33: export and import of .camou files (with and without a
// password) and backup / restore of everything. Profiles made and used in
// one app (sandbox A) are exported, then imported into a second app
// (sandbox B, its own vault key, like another machine): they must open there
// with their browser data, fingerprint, notes, proxy login and 2FA intact.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { webServer } from "./harness.mjs";
import { base32Encode, errorOf, pageFingerprint, profileDir, readSiteData, restart, scratchDir, sha256, start, totp, withProfile, writeSiteData } from "./profiles-lib.mjs";

let web;
let files;
/** What sandbox A made, to compare in sandbox B. */
const a = { profiles: {} };

before(async () => {
  web = await webServer();
  files = scratchDir("archive");
});

after(async () => {
  await web?.close();
  if (files) fs.rmSync(files, { recursive: true, force: true });
});

const view = async (app, id) => (await app.invoke("profiles_list")).find((p) => p.id === id);
const fpHash = (app, id) => sha256(path.join(profileDir(app, id), "fingerprint.json"));
const newToken = () => `t${crypto.randomBytes(6).toString("hex")}`;
const proxyOf = (user, pass) => ({ kind: "http", host: "10.255.255.1", port: 3128, username: user, password: pass, config: "", certificates: [], proxyId: null, bypass: [], rotateEveryMin: 0, rotateGroup: null, rotateLink: false });

/** The app's 2FA codes for a profile against RFC 6238 on our copy of the secret. */
async function codesMatch(app, id, secret) {
  const t0 = Date.now() / 1000;
  const got = await app.invoke("profiles_totp_codes", { id }).catch((e) => [{ code: `error: ${e.message}` }]);
  const t1 = Date.now() / 1000;
  const want = [totp(secret, { time: t0 }), totp(secret, { time: t1 })];
  return { ok: got.length === 1 && want.includes(got[0].code), got: got.map((c) => c.code), want };
}

describe("sandbox A: make profiles, export, back up", { timeout: 900_000 }, () => {
  let app;
  before(async () => {
    app = await start({ name: "profiles-archive-a", settings: { language: "en" } });
  });
  after(async () => {
    await app?.stop();
  });

  it("makes profiles with browser data, notes, proxy login, 2FA, group, tags, status and a locked one", async () => {
    const group = await app.invoke("groups_save", { input: { name: "Moved group", color: "#f59e0b" } });
    const status = await app.invoke("statuses_save", { input: { name: "Moved status", color: "#22c55e" } });
    a.group = group.id;
    a.status = status.id;
    const specs = {
      cat: { engine: "camoucat", name: "Export cat", notes: `<p>cat notes ${newToken()}</p>`, groupId: group.id, statusId: status.id, tags: ["moved-tag"] },
      wolf: { engine: "camouwolf", name: "Export wolf", notes: `<p>wolf notes ${newToken()}</p>` },
      proxy: { engine: "camoucat", name: "Export proxy", notes: "<p>has a proxy</p>", proxy: proxyOf(`u-${newToken()}`, `p-${newToken()}`) },
    };
    for (const [key, settings] of Object.entries(specs)) {
      const r = await app.invoke("profiles_create", { input: { settings, count: 1 } });
      assert.equal(r.ids.length, 1, `create failed: ${r.error}`);
      a.profiles[key] = { id: r.ids[0], notes: settings.notes, proxy: settings.proxy ?? null };
    }
    const lockedPassword = `lock-${newToken()}`;
    const r = await app.invoke("profiles_create", {
      input: { settings: { engine: "camoucat", name: "Export locked", notes: `<p>locked notes ${newToken()}</p>` }, count: 1, password: lockedPassword, passwordHint: "", encryptData: true },
    });
    a.profiles.locked = { id: r.ids[0], password: lockedPassword, notes: (await view(app, r.ids[0])).notes };

    for (const key of ["cat", "wolf", "locked"]) {
      const m = a.profiles[key];
      m.secret = base32Encode(crypto.randomBytes(20));
      await app.invoke("profiles_totp_add", { id: m.id, input: m.secret, label: key });
      m.token = newToken();
      await withProfile(app, m.id, async ({ page }) => {
        await page.goto(`${web.url}/site`);
        await writeSiteData(page, m.token);
        m.fingerprint = await pageFingerprint(page);
      });
    }
    for (const m of Object.values(a.profiles)) m.fpHash = fpHash(app, m.id);
    assert.ok(fs.existsSync(path.join(profileDir(app, a.profiles.locked.id), "data.sealed")));
  });

  it("exports with and without a password; a protected file needs the right password to open", async () => {
    const ids = ["cat", "wolf", "proxy", "locked"].map((k) => a.profiles[k].id);
    const plain = await app.invoke("profiles_export", { input: { ids, path: path.join(files, "plain"), password: null, includeData: true } });
    assert.equal(plain.profiles, 4);
    assert.ok(plain.path.endsWith("plain.camou"), `the file did not get the .camou extension: ${plain.path}`);
    a.plain = plain.path;
    const locked = await app.invoke("profiles_export", { input: { ids: [a.profiles.cat.id], path: path.join(files, "protected.camou"), password: "file-pass-1", includeData: true } });
    a.protected = locked.path;
    const head = fs.readFileSync(a.protected).subarray(0, 8).toString("latin1");
    assert.equal(head, "CAMOUENC", "a password-protected export is not encrypted");
    assert.ok(!fs.readFileSync(a.protected).includes(Buffer.from(a.profiles.cat.token)), "the protected file shows the browser data");
    assert.match(await errorOf(app.invoke("profiles_inspect_file", { path: a.protected, password: null })), /\[password_required\]/);
    assert.match(await errorOf(app.invoke("profiles_inspect_file", { path: a.protected, password: "nope" })), /\[wrong_password\]/);
    const info = await app.invoke("profiles_inspect_file", { path: a.protected, password: "file-pass-1" });
    assert.deepEqual([info.kind, info.encrypted, info.includesData, info.profiles.map((p) => p.id)], ["profiles", true, true, [a.profiles.cat.id]]);
    const plainInfo = await app.invoke("profiles_inspect_file", { path: a.plain, password: null });
    assert.deepEqual(plainInfo.profiles.map((p) => [p.id, p.locked]).sort(), ids.map((id) => [id, id === a.profiles.locked.id]).sort());
  });

  it("fills the libraries a backup must carry: a proxy with its login, an extension, a recipe, a data table, a schedule and a cookie robot", async () => {
    const lib = {};
    lib.proxyPass = `pp-${newToken()}`;
    lib.proxy = (await app.invoke("proxies_save", { entry: { name: "Backup proxy", kind: "http", host: "10.255.255.2", port: 3129, username: "backup-user", password: lib.proxyPass } })).id;
    const extDir = path.join(files, "backup-extension");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Backup extension", version: "1.0.0", description: "Rides along in a backup" }));
    lib.ext = (await app.invoke("extensions_add", { input: { source: "file", ref: "", path: extDir, engine: "camouwolf", replace: null } })).id;
    lib.recipe = (await app.invoke("recipe_save", { recipe: { name: "Backup recipe", steps: [] } })).id;
    const table = await app.invoke("table_create", { name: "Backup table", columns: ["user"] });
    lib.table = table.id;
    lib.cell = `cell-${newToken()}`;
    await app.invoke("table_add_row", { key: table.id });
    await app.invoke("table_set_cell", { key: table.id, position: 0, column: "user", value: lib.cell });
    lib.botToken = `123456:${newToken()}`;
    lib.task = (
      await app.invoke("task_save", {
        task: { name: "Backup schedule", kind: "recipe", enabled: false, run: { recipeId: lib.recipe, profileIds: [a.profiles.cat.id] }, schedule: { kind: "manual" }, notify: { kind: "telegram", token: lib.botToken, chatId: "42" } },
      })
    ).id;
    lib.robot = (
      await app.invoke("robot_save", {
        task: { name: "Backup robot", enabled: false, profileIds: [a.profiles.cat.id], groupIds: [], urls: ["example.org"], schedule: { kind: "manual", everyMinutes: 240, at: "09:00", days: [] } },
      })
    ).id;
    assert.ok(Object.values(lib).every(Boolean), `something was not made: ${JSON.stringify(lib)}`);
    a.lib = lib;
  });

  it("backs up everything with the settings, in a password-protected file", async () => {
    await app.invoke("update_settings", { patch: { trashRetentionDays: 12 } });
    const b = await app.invoke("profiles_backup", { input: { path: path.join(files, "backup.camou"), password: "backup-pass-1", includeData: true, includeSettings: true } });
    assert.equal(b.profiles, 4);
    a.backup = b.path;
    const info = await app.invoke("profiles_inspect_file", { path: a.backup, password: "backup-pass-1" });
    assert.deepEqual([info.kind, info.includesSettings, info.profiles.length], ["backup", true, 4]);
    assert.deepEqual(
      Object.keys(info.appData ?? {}).sort(),
      ["extensions", "proxies", "recipes", "robots", "tables", "tasks"],
      `the backup does not hold every library: ${JSON.stringify(info.appData)}`,
    );
  });

  it("an import into the same app makes copies with the same notes, proxy login and 2FA", async () => {
    const r = await app.invoke("profiles_import", { input: { path: a.plain, password: null, only: [a.profiles.cat.id, a.profiles.proxy.id], groupId: null } });
    assert.equal(r.ids.length, 2, `import failed: ${JSON.stringify(r)}`);
    assert.ok(!r.ids.includes(a.profiles.cat.id), "an import over an existing profile must make a new copy");
    const [cat, proxy] = await Promise.all(r.ids.map((id) => view(app, id)));
    const problems = [];
    if (cat.notes !== a.profiles.cat.notes) problems.push(`notes are ${JSON.stringify(cat.notes.slice(0, 40))}`);
    if (proxy.proxy.username !== a.profiles.proxy.proxy.username || proxy.proxy.password !== a.profiles.proxy.proxy.password)
      problems.push(`proxy login is ${JSON.stringify([proxy.proxy.username.slice(0, 30), proxy.proxy.password.slice(0, 30)])}`);
    const codes = await codesMatch(app, cat.id, a.profiles.cat.secret);
    if (!codes.ok) problems.push(`2FA codes ${JSON.stringify(codes.got)} instead of ${JSON.stringify(codes.want)}`);
    assert.deepEqual(problems, [], `the imported copy lost its secrets: ${problems.join("; ")}`);
  });
});

describe("sandbox B (another machine): import and restore", { timeout: 1_200_000 }, () => {
  let app;
  before(async () => {
    app = await start({ name: "profiles-archive-b", settings: { language: "en" } });
  });
  after(async () => {
    await app?.stop();
  });

  it("imports the file with the same ids, fingerprints, group, status and tags", async () => {
    assert.ok(a.plain, "sandbox A did not export");
    const r = await app.invoke("profiles_import", { input: { path: a.plain, password: null, only: [], groupId: null } });
    assert.deepEqual([...r.ids].sort(), Object.values(a.profiles).map((m) => m.id).sort(), `import: ${JSON.stringify(r)}`);
    for (const [key, m] of Object.entries(a.profiles)) {
      assert.equal(fpHash(app, m.id), m.fpHash, `${key}: fingerprint.json changed on the way`);
    }
    const cat = await view(app, a.profiles.cat.id);
    assert.equal(cat.groupId, a.group, "the group did not come along");
    assert.equal(cat.statusId, a.status, "the status did not come along");
    assert.deepEqual(cat.tags, ["moved-tag"]);
    const lib = await app.invoke("library_get");
    assert.ok(lib.groups.some((g) => g.id === a.group && g.name === "Moved group"));
    assert.ok(lib.statuses.some((s) => s.id === a.status && s.name === "Moved status"));
  });

  it("the imported profiles open with their browser data and the same fingerprint (both engines)", async () => {
    for (const key of ["cat", "wolf"]) {
      const m = a.profiles[key];
      await withProfile(app, m.id, async ({ page }) => {
        await page.goto(`${web.url}/site`);
        assert.deepEqual(await readSiteData(page), { cookie: m.token, local: m.token, idb: m.token }, `${key}: browser data lost in the move`);
        assert.deepEqual(await pageFingerprint(page), m.fingerprint, `${key}: the page sees another fingerprint after the move`);
      });
    }
  });

  it("the locked profile stays locked and opens with its password, data intact", async () => {
    const m = a.profiles.locked;
    const v = await view(app, m.id);
    assert.equal(v.sealed, true, "an imported locked profile is open without its password");
    assert.match(await errorOf(app.invoke("profiles_unlock", { id: m.id, password: "wrong" })), /\[wrong_password\]/);
    const open = await app.invoke("profiles_unlock", { id: m.id, password: m.password });
    assert.equal(open.notes, m.notes);
    const codes = await codesMatch(app, m.id, m.secret);
    assert.ok(codes.ok, `2FA codes of the locked profile: ${JSON.stringify(codes)}`);
    await withProfile(app, m.id, async ({ page }) => {
      await page.goto(`${web.url}/site`);
      assert.deepEqual(await readSiteData(page), { cookie: m.token, local: m.token, idb: m.token }, "the locked profile's data was lost");
      assert.deepEqual(await pageFingerprint(page), m.fingerprint);
    });
  });

  it("notes, proxy login and 2FA of the profiles without a password come along", async () => {
    const problems = [];
    for (const key of ["cat", "wolf", "proxy"]) {
      const m = a.profiles[key];
      const p = await view(app, m.id);
      if (p.notes !== m.notes) problems.push(`${key} notes: ${JSON.stringify(p.notes.slice(0, 40))}`);
      if (m.proxy && (p.proxy.username !== m.proxy.username || p.proxy.password !== m.proxy.password))
        problems.push(`${key} proxy login: ${JSON.stringify([p.proxy.username.slice(0, 30), p.proxy.password.slice(0, 30)])}`);
      if (m.secret) {
        const c = await codesMatch(app, m.id, m.secret);
        if (!c.ok) problems.push(`${key} 2FA: ${JSON.stringify(c.got)}`);
      }
    }
    assert.deepEqual(problems, [], `secrets broken after moving to another app: ${problems.join("; ")}`);
  });

  it("a password-protected file imports, as a new copy when the profile is already here", async () => {
    assert.match(await errorOf(app.invoke("profiles_import", { input: { path: a.protected, password: "nope", only: [], groupId: null } })), /\[wrong_password\]/);
    const r = await app.invoke("profiles_import", { input: { path: a.protected, password: "file-pass-1", only: [], groupId: null } });
    assert.equal(r.ids.length, 1, JSON.stringify(r));
    assert.notEqual(r.ids[0], a.profiles.cat.id);
    await withProfile(app, r.ids[0], async ({ page }) => {
      await page.goto(`${web.url}/site`);
      assert.deepEqual(await readSiteData(page), { cookie: a.profiles.cat.token, local: a.profiles.cat.token, idb: a.profiles.cat.token });
    });
    a.copyInB = r.ids[0];
  });

  it("after a restart of the other app, notes, proxy login and 2FA are still there", async () => {
    await restart(app);
    const problems = [];
    for (const key of ["cat", "proxy"]) {
      const m = a.profiles[key];
      const p = await view(app, m.id);
      if (p.notes !== m.notes) problems.push(`${key} notes: ${JSON.stringify(p.notes.slice(0, 40))}`);
      if (m.proxy && (p.proxy.username !== m.proxy.username || p.proxy.password !== m.proxy.password))
        problems.push(`${key} proxy login: ${JSON.stringify([p.proxy.username, p.proxy.password])}`);
    }
    const c = await codesMatch(app, a.profiles.cat.id, a.profiles.cat.secret);
    if (!c.ok) problems.push(`cat 2FA: ${JSON.stringify(c.got)}`);
    assert.deepEqual(problems, [], `secrets lost after the other app restarted: ${problems.join("; ")}`);
  });

  it("restores the backup: merge keeps what is here and brings the settings; replace puts everything back and keeps the old aside", async () => {
    assert.match(await errorOf(app.invoke("profiles_restore_backup", { input: { path: a.backup, password: "nope", replace: false, restoreSettings: true } })), /\[wrong_password\]/);
    const merged = await app.invoke("profiles_restore_backup", { input: { path: a.backup, password: "backup-pass-1", replace: false, restoreSettings: true } });
    assert.deepEqual(merged.ids, [], "a merge restore brought in profiles that are already here");
    assert.equal(merged.skipped.length, 4);
    assert.equal(merged.settingsRestored, true);
    assert.equal((await app.invoke("get_settings")).trashRetentionDays, 12, "the backup's settings were not restored");

    const replaced = await app.invoke("profiles_restore_backup", { input: { path: a.backup, password: "backup-pass-1", replace: true, restoreSettings: false } });
    assert.deepEqual([...replaced.ids].sort(), Object.values(a.profiles).map((m) => m.id).sort());
    assert.ok(replaced.movedAside && fs.existsSync(replaced.movedAside), "the replaced profiles were not kept aside");
    assert.ok(fs.existsSync(path.join(replaced.movedAside, a.copyInB ?? "none")), "the profile only B had is not in the folder set aside");
    const ids = (await app.invoke("profiles_list")).map((p) => p.id).sort();
    assert.deepEqual(ids, Object.values(a.profiles).map((m) => m.id).sort(), "after a replace restore the list is not the backup's");
    const m = a.profiles.wolf;
    await withProfile(app, m.id, async ({ page }) => {
      await page.goto(`${web.url}/site`);
      assert.deepEqual(await readSiteData(page), { cookie: m.token, local: m.token, idb: m.token }, "the restored profile lost its data");
    });
  });

  it("after restoring the backup on the other app, notes, proxy login and 2FA are there", async () => {
    const problems = [];
    for (const key of ["cat", "proxy"]) {
      const m = a.profiles[key];
      const p = await view(app, m.id);
      if (p.notes !== m.notes) problems.push(`${key} notes: ${JSON.stringify(p.notes.slice(0, 40))}`);
      if (m.proxy && (p.proxy.username !== m.proxy.username || p.proxy.password !== m.proxy.password))
        problems.push(`${key} proxy login: ${JSON.stringify([p.proxy.username.slice(0, 30), p.proxy.password.slice(0, 30)])}`);
    }
    const c = await codesMatch(app, a.profiles.cat.id, a.profiles.cat.secret);
    if (!c.ok) problems.push(`cat 2FA: ${JSON.stringify(c.got)}`);
    assert.deepEqual(problems, [], `secrets lost by a backup restored on another machine: ${problems.join("; ")}`);
  });

  it("the backup brought back the proxy library, extensions, recipes, data tables, schedules and cookie robots with their secrets, after a restart too", async () => {
    const lib = a.lib;
    assert.ok(lib, "sandbox A did not fill its libraries");
    const missing = async () => {
      const problems = [];
      const px = (await app.invoke("proxies_list")).find((p) => p.id === lib.proxy);
      if (!px) problems.push("the library proxy is missing");
      else if (px.username !== "backup-user" || px.password !== lib.proxyPass) problems.push(`proxy login ${JSON.stringify([px.username, px.password.slice(0, 30)])}`);
      const ext = (await app.invoke("extensions_list")).find((e) => e.id === lib.ext);
      if (!ext) problems.push("the extension is missing");
      else if (!fs.existsSync(path.join(app.data, ext.dir, "manifest.json"))) problems.push(`the extension's files are missing (${ext.dir})`);
      if (!(await app.invoke("recipes_list")).some((r) => r.id === lib.recipe)) problems.push("the recipe is missing");
      const rows = await app.invoke("table_rows", { key: lib.table, offset: 0, limit: 10, search: "" }).catch((e) => ({ error: e.message }));
      if (rows.rows?.[0]?.[1]?.user !== lib.cell) problems.push(`table rows: ${JSON.stringify(rows).slice(0, 160)}`);
      const task = (await app.invoke("tasks_list")).tasks.find((t) => t.id === lib.task);
      if (!task) problems.push("the schedule is missing");
      else if (task.notify?.token !== lib.botToken) problems.push(`the schedule's bot token is ${JSON.stringify(String(task.notify?.token).slice(0, 30))}`);
      if (!(await app.invoke("robot_list")).tasks.some((t) => t.id === lib.robot)) problems.push("the cookie robot is missing");
      return problems;
    };
    assert.deepEqual(await missing(), [], "right after the restore");
    await restart(app);
    assert.deepEqual(await missing(), [], "after a restart of the other app");
  });
});
