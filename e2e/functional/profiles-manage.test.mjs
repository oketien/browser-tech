// PLAN group C, items 20-25 and 30: making and organising profiles in the
// real app (no browser needs to open for these): bulk create with a name
// pattern, templates, edit, bulk edit (also the window's "one proxy each"),
// clone, engine switch, groups, tags, statuses, pin, notes, trash with its
// automatic emptying, 2FA codes against an independent RFC 6238, and the
// secrets a profile file keeps encrypted. Ends with a restart that must keep
// all of it.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { base32Encode, errorOf, profileDir, readJson, reopen, setFieldValue, sha256, start, totp, waitUntil } from "./profiles-lib.mjs";

let app;
/** What earlier tests made, checked again after the restart at the end. */
const kept = {};

before(async () => {
  app = await start({ name: "profiles-manage", settings: { language: "en" } });
});

after(async () => {
  await app?.stop();
});

const list = () => app.invoke("profiles_list");
const byId = async (id) => {
  const p = (await list()).find((x) => x.id === id);
  assert.ok(p, `profile ${id} is not listed`);
  return p;
};
const library = () => app.invoke("library_get");
async function createMany(settings, count, namePattern = "", startNumber = 0, extra = {}) {
  const r = await app.invoke("profiles_create", { input: { settings: { engine: "camoucat", ...settings }, count, namePattern, startNumber, ...extra } });
  assert.equal(r.failed, 0, `profiles_create failed: ${r.error}`);
  assert.equal(r.ids.length, count, `profiles_create made ${r.ids.length} of ${count}: ${r.error}`);
  return r.ids;
}
const createOne = async (settings, extra) => (await createMany(settings, 1, "", 0, extra))[0];
const fpHash = (id) => sha256(path.join(profileDir(app, id), "fingerprint.json"));
const rawProfile = (id) => fs.readFileSync(path.join(profileDir(app, id), "profile.json"), "utf8");
const history = (id) => app.invoke("profiles_history", { id, limit: 50 });
const today = () => new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD, local time like the app's {date}

describe("profiles: create, templates, edit", { timeout: 600_000 }, () => {
  it("creates many profiles at once from a name pattern and a start number, each with its own fingerprint (item 20)", async () => {
    const cat = await createMany({ name: "Shop" }, 3, "{name}-{0n}", 8);
    const made = await Promise.all(cat.map(byId));
    assert.deepEqual(made.map((p) => p.name), ["Shop-08", "Shop-09", "Shop-10"], "{0n} pads to the width of the last number");
    for (const p of made) {
      assert.equal(p.engine, "camoucat");
      assert.equal(p.fingerprint?.engine, "camoucat", `${p.name} has no Camoucat fingerprint summary`);
      assert.ok(fs.existsSync(path.join(profileDir(app, p.id), "fingerprint.json")), `${p.name} has no fingerprint.json`);
    }
    assert.equal(new Set(cat.map(fpHash)).size, 3, "profiles made together share a fingerprint record");
    assert.ok(made[0].order < made[1].order && made[1].order < made[2].order, "bulk-made profiles are not in creation order");

    const wolf = await createMany({ engine: "camouwolf", name: "ignored" }, 2, "Acc {n}", 5);
    const wolves = await Promise.all(wolf.map(byId));
    assert.deepEqual(wolves.map((p) => p.name), ["Acc 5", "Acc 6"]);
    assert.ok(wolves.every((p) => p.fingerprint?.engine === "camouwolf" && /Chrome\//.test(p.fingerprint.userAgent)), "Camouwolf profiles need a Chromium fingerprint");
    assert.notEqual(fpHash(wolf[0]), fpHash(wolf[1]));

    const plain = await Promise.all((await createMany({ name: "Base" }, 2)).map(byId));
    assert.deepEqual(plain.map((p) => p.name), ["Base 1", "Base 2"], "no pattern: “{name} {n}” from 1");
    const dated = await Promise.all((await createMany({ name: "x" }, 2, "{date} #{n}", 1)).map(byId));
    assert.deepEqual(dated.map((p) => p.name), [`${today()} #1`, `${today()} #2`]);
    const fixed = await Promise.all((await createMany({ name: "x" }, 2, "Fixed", 3)).map(byId));
    assert.deepEqual(fixed.map((p) => p.name), ["Fixed 3", "Fixed 4"], "a pattern without {n} still numbers the profiles");
    kept.bulk = cat;
  });

  it("saves a template (without the notes, proxy password sealed) and creates profiles from it (item 22)", async () => {
    const targets = await app.invoke("fingerprint_os_targets");
    const os = targets.camoucat.includes("macos") ? "macos" : targets.camoucat[0];
    const group = await app.invoke("groups_save", { input: { name: "Template group", color: "#10b981" } });
    const secret = `tpl-pass-${crypto.randomBytes(4).toString("hex")}`;
    const settings = {
      name: "From template",
      engine: "camoucat",
      browserVersion: null,
      os,
      groupId: group.id,
      tags: ["tpl-tag"],
      statusId: "active",
      notes: "<p>notes are not kept in templates</p>",
      proxy: { kind: "socks5", host: "10.9.8.7", port: 1080, username: "tpl-user", password: secret, config: "", certificates: [], proxyId: null, bypass: ["*.local"], rotateEveryMin: 0, rotateGroup: null, rotateLink: false },
      locale: { mode: "manual", value: "fr-FR" },
      timezone: { mode: "manual", value: "Europe/Paris" },
      geolocation: { mode: "block", latitude: 0, longitude: 0, accuracy: 100 },
      startUrls: ["https://example.org/"],
      fingerprintOptions: { blockWebrtc: true },
      ephemeral: false,
      clearOnClose: { cookies: true, history: false, cache: true, siteData: false, sessions: false, downloads: false },
      extensions: [],
    };
    const tpl = await app.invoke("templates_save", { input: { name: "Shop template", settings, count: 2, namePattern: "T-{0n}" } });
    assert.equal(tpl.name, "Shop template");
    assert.equal(tpl.count, 2);
    assert.equal(tpl.namePattern, "T-{0n}");
    assert.equal(tpl.settings.notes, "", "a template keeps no notes (documented)");
    assert.equal(tpl.settings.proxy.password, secret);
    const libFile = fs.readFileSync(path.join(app.data, "library.json"), "utf8");
    assert.ok(!libFile.includes(secret), "the template's proxy password is written in plain to library.json");
    assert.ok(libFile.includes("vault1:"), "library.json has no sealed value");

    // As the create form does with a template: its settings, count and pattern.
    const fromLib = (await library()).templates.find((t) => t.id === tpl.id);
    assert.ok(fromLib, "the saved template is not in the library");
    const ids = await createMany(fromLib.settings, fromLib.count, fromLib.namePattern, 1);
    const made = await Promise.all(ids.map(byId));
    assert.deepEqual(made.map((p) => p.name), ["T-1", "T-2"]);
    for (const p of made) {
      assert.equal(p.groupId, group.id);
      assert.deepEqual(p.tags, ["tpl-tag"]);
      assert.equal(p.statusId, "active");
      assert.equal(p.os, os, "the template's OS is not used");
      assert.equal(p.fingerprint.os, os, "the fingerprint was not drawn for the template's OS");
      assert.deepEqual([p.proxy.kind, p.proxy.host, p.proxy.port, p.proxy.username, p.proxy.password], ["socks5", "10.9.8.7", 1080, "tpl-user", secret]);
      assert.deepEqual(p.proxy.bypass, ["*.local"]);
      assert.deepEqual(p.locale, { mode: "manual", value: "fr-FR" });
      assert.deepEqual(p.timezone, { mode: "manual", value: "Europe/Paris" });
      assert.equal(p.geolocation.mode, "block");
      assert.deepEqual(p.startUrls, ["https://example.org/"]);
      assert.equal(p.fingerprintOptions.blockWebrtc, true);
      assert.equal(p.clearOnClose.cookies, true);
      assert.equal(p.clearOnClose.cache, true);
      assert.equal(p.notes, "");
    }

    // Changed and deleted.
    const changed = await app.invoke("templates_save", { input: { id: tpl.id, name: "Shop template v2", settings: { ...settings, tags: ["v2"] }, count: 3, namePattern: "V-{n}" } });
    assert.equal(changed.id, tpl.id);
    const again = (await library()).templates.filter((t) => t.id === tpl.id);
    assert.equal(again.length, 1);
    assert.deepEqual([again[0].name, again[0].count, again[0].settings.tags], ["Shop template v2", 3, ["v2"]]);
    const other = await app.invoke("templates_save", { input: { name: "Throwaway", settings: { engine: "camouwolf" }, count: 1, namePattern: "" } });
    await app.invoke("templates_delete", { id: other.id });
    assert.ok(!(await library()).templates.some((t) => t.id === other.id), "a deleted template is still listed");
    assert.match(await errorOf(app.invoke("templates_save", { input: { name: "  ", settings: {}, count: 1 } })), /needs a name/);
    kept.template = { id: tpl.id, secret };
  });

  it("edits a profile: name, rich-text notes, tags, status, pin, locale, start pages, OS (items 21, 25)", async () => {
    const id = await createOne({ name: "Editable" });
    const before = await byId(id);
    const fpBefore = fpHash(id);
    const notes = `<h2>Account</h2><p><strong>bold</strong> <em>italic</em> <a href="https://example.com">link</a> note-${crypto.randomBytes(3).toString("hex")}</p><ul><li>one</li></ul>`;
    const after = await app.invoke("profiles_update", {
      id,
      patch: { name: "Edited name", notes, tags: ["alpha", "Beta"], statusId: "warming", pinned: true, locale: { mode: "manual", value: "de-DE" }, startUrls: ["https://example.com/a"] },
    });
    assert.equal(after.name, "Edited name");
    assert.equal(after.notes, notes, "rich-text notes come back changed");
    assert.deepEqual(after.tags, ["alpha", "Beta"]);
    assert.equal(after.statusId, "warming");
    assert.equal(after.pinned, true);
    assert.deepEqual(after.locale, { mode: "manual", value: "de-DE" });
    assert.deepEqual(after.startUrls, ["https://example.com/a"]);
    // The language set by hand is what pages read (navigator.languages follows
    // the locale at launch), so the summary shows it; nothing else changes.
    assert.equal(fpHash(id), fpBefore, "editing other fields must not change the fingerprint record");
    assert.deepEqual(after.fingerprint.languages, ["de-DE", "de"], "the summary does not show the languages the locale set by hand gives pages");
    assert.deepEqual({ ...after.fingerprint, languages: null }, { ...before.fingerprint, languages: null }, "editing other fields must not change the fingerprint");
    const edited = (await history(id)).find((h) => h.kind === "edited");
    assert.ok(edited, "no “edited” entry in the history");
    for (const f of ["name", "notes", "tags", "statusId", "pinned", "locale", "startUrls"]) assert.ok(edited.detail.fields.includes(f), `history does not list ${f} as changed`);
    assert.ok((await library()).tags.some((t) => t.name === "Beta"), "new tags are not added to the library");

    // Fields only their own commands change are ignored, not taken.
    const guarded = await app.invoke("profiles_update", { id, patch: { engine: "camouwolf", openCount: 99, deletedAt: new Date().toISOString(), fingerprint: null } });
    assert.equal(guarded.engine, "camoucat");
    assert.equal(guarded.openCount, 0);
    assert.equal(guarded.deletedAt, null);
    assert.deepEqual(guarded.fingerprint, after.fingerprint);

    // A new OS draws a new fingerprint for it.
    const fp0 = fpHash(id);
    const targets = await app.invoke("fingerprint_os_targets");
    const os = targets.camoucat.find((o) => o !== before.os);
    const moved = await app.invoke("profiles_update", { id, patch: { os } });
    assert.equal(moved.os, os);
    assert.equal(moved.fingerprint.os, os, "the fingerprint summary still claims the old OS");
    assert.notEqual(fpHash(id), fp0, "fingerprint.json did not change with the OS");
    assert.match(await errorOf(app.invoke("profiles_update", { id, patch: { os: "beos" } })), /unknown OS/);
    kept.edited = { id, notes, os };
  });

  it("bulk-edits group, status, tags and settings of many profiles; name and OS stay (item 23)", async () => {
    const group = await app.invoke("groups_save", { input: { name: "Bulk group" } });
    const ids = await createMany({ name: "Bulk", tags: ["old", "keep"] }, 3, "Bulk {n}", 1);
    const r = await app.invoke("profiles_bulk_update", {
      ids,
      patch: {
        set: {
          groupId: group.id,
          statusId: "banned",
          locale: { mode: "manual", value: "ja-JP" },
          timezone: { mode: "manual", value: "Asia/Tokyo" },
          startUrls: ["https://example.net/"],
          ephemeral: true,
          clearOnClose: { cookies: true, history: true, cache: false, siteData: false, sessions: false, downloads: false },
          name: "must not rename",
          os: "linux",
        },
        tagsAdd: ["bulk-a", "bulk-b"],
        tagsRemove: ["OLD"],
      },
    });
    assert.deepEqual([...r.updated].sort(), [...ids].sort());
    assert.deepEqual(r.skipped, []);
    for (const [i, id] of ids.entries()) {
      const p = await byId(id);
      assert.equal(p.name, `Bulk ${i + 1}`, "bulk edit renamed a profile");
      assert.equal(p.groupId, group.id);
      assert.equal(p.statusId, "banned");
      assert.deepEqual(p.tags, ["keep", "bulk-a", "bulk-b"], "tags were not added and removed (case-insensitively)");
      assert.deepEqual(p.locale, { mode: "manual", value: "ja-JP" });
      assert.deepEqual(p.timezone, { mode: "manual", value: "Asia/Tokyo" });
      assert.deepEqual(p.startUrls, ["https://example.net/"]);
      assert.equal(p.ephemeral, true);
      assert.equal(p.clearOnClose.history, true);
    }
    // A locked profile takes only where it is filed (group, tags, status, pin).
    const locked = await createOne({ name: "Bulk locked" }, { password: "bulk-pass-1", passwordHint: "" });
    await app.invoke("profiles_lock", { ids: [locked] });
    const settingsPatch = await app.invoke("profiles_bulk_update", { ids: [locked, ids[0]], patch: { set: { startUrls: ["https://example.com/x"] } } });
    assert.deepEqual(settingsPatch.skipped, [locked], "a locked profile's settings were changed without its password");
    const organize = await app.invoke("profiles_bulk_update", { ids: [locked], patch: { set: { groupId: group.id }, tagsAdd: ["filed"] } });
    assert.deepEqual(organize.updated, [locked], "filing a locked profile in a group should not need its password");
    const lp = await byId(locked);
    assert.equal(lp.groupId, group.id);
    assert.deepEqual(lp.tags, ["filed"]);
  });

  it("bulk edit in the window gives each profile its own proxy from a list, in turn (item 23)", async () => {
    const ids = await createMany({ name: "pxbulk" }, 3, "pxbulk {n}", 1);
    const s = app.session;
    try {
      await (await s.waitFor("nav button", "Profiles")).click();
      const search = await s.waitFor('input[placeholder^="Search name"]');
      await search.type("pxbulk");
      await waitUntil(async () => (await s.findAll("[data-profile]")).length === 3, "the search to show the 3 profiles", 15_000);
      await (await s.waitFor("div.sticky.top-0 input[type=checkbox]")).click();
      await (await s.button("Bulk edit")).click();
      await s.waitFor('[role="dialog"]', "Edit 3 profiles");
      const proxyBox = await s.run(
        `const l = [...document.querySelectorAll('[role="dialog"] label')].find((x) => x.innerText.trim() === "Proxy");
         return l ? l.querySelector("input") : null;`,
      );
      assert.ok(proxyBox, "no Proxy checkbox in the bulk edit dialog");
      await s.cmd("POST", `/element/${Object.values(proxyBox)[0]}/click`, {});
      await (await s.button("One proxy each")).click();
      const area = await s.waitFor('[role="dialog"] textarea[placeholder^="1.2.3.4:8080"]');
      await setFieldValue(s, area, "socks5://u1:p1@10.0.0.1:1081\n10.0.0.2:8082:u2:p2");
      await (await s.button("Apply")).click();
      await waitUntil(async () => (await s.findAll('[role="dialog"]', "Edit 3 profiles")).length === 0, "the dialog to close", 15_000);
    } catch (e) {
      await app.screenshot("bulk-proxy-list");
      throw e;
    }
    const got = await Promise.all(ids.map(byId));
    const show = (p) => `${p.proxy.kind}://${p.proxy.username}:${p.proxy.password}@${p.proxy.host}:${p.proxy.port}`;
    assert.deepEqual(got.map(show), ["socks5://u1:p1@10.0.0.1:1081", "http://u2:p2@10.0.0.2:8082", "socks5://u1:p1@10.0.0.1:1081"], "proxies were not handed out one per profile, in turn");
    // Clear the search for later window use.
    await setFieldValue(app.session, await app.session.waitFor('input[placeholder^="Search name"]'), "");
  });

  it("the New profile window creates many profiles from a name pattern and a start number (item 20)", async () => {
    const s = app.session;
    const before = new Set((await list()).map((p) => p.id));
    try {
      await (await s.waitFor("nav button", "Profiles")).click();
      await (await s.button("New profile")).click();
      const dialog = '[role="dialog"]';
      await setFieldValue(s, await s.waitFor(`${dialog} input[placeholder="Leave empty for an automatic name"]`), "UI Shop");
      await setFieldValue(s, await s.waitFor(`${dialog} input[type="number"][max="500"]`), "3");
      await setFieldValue(s, await s.waitFor(`${dialog} input[placeholder="{name} {n}"]`), "{name}-{0n}");
      const numbers = await s.findAll(`${dialog} input[type="number"]`);
      assert.equal(numbers.length, 2, "no “starting at” field next to the count");
      await setFieldValue(s, numbers[1], "8");
      await (await s.button("Create 3 profiles")).click();
      await waitUntil(async () => (await list()).filter((p) => !before.has(p.id)).length >= 3, "the 3 profiles to be made", 90_000);
      await waitUntil(async () => (await s.findAll(dialog, "Create 3 profiles")).length === 0, "the window to close", 15_000);
    } catch (e) {
      await app.screenshot("create-many");
      throw e;
    }
    const made = (await list()).filter((p) => !before.has(p.id));
    assert.deepEqual(made.map((p) => p.name).sort(), ["UI Shop-08", "UI Shop-09", "UI Shop-10"]);
    assert.equal(new Set(made.map((p) => fpHash(p.id))).size, 3, "the window's profiles share a fingerprint");
  });
});

describe("profiles: clone, engine, groups, tags, statuses, trash", { timeout: 600_000 }, () => {
  it("clones without browser data, with a new or the same fingerprint (item 21)", async () => {
    const group = await app.invoke("groups_save", { input: { name: "Clone group" } });
    const src = await createOne({ name: "Original", tags: ["c1"], groupId: group.id, statusId: "new", notes: "clone notes", locale: { mode: "manual", value: "es-ES" } });
    await app.invoke("profiles_update", { id: src, patch: { pinned: true } });
    const r = await app.invoke("profiles_clone", { input: { id: src, count: 2, namePattern: "", copyData: false, newFingerprint: true } });
    assert.equal(r.ids.length, 2, `clone failed: ${r.error}`);
    const copies = await Promise.all(r.ids.map(byId));
    assert.deepEqual(copies.map((p) => p.name), ["Original (copy 1)", "Original (copy 2)"]);
    const original = await byId(src);
    for (const c of copies) {
      assert.notEqual(c.id, src);
      assert.equal(c.groupId, group.id);
      assert.deepEqual(c.tags, ["c1"]);
      assert.equal(c.notes, "clone notes");
      assert.deepEqual(c.locale, original.locale);
      assert.equal(c.openCount, 0);
      assert.notEqual(fpHash(c.id), fpHash(src), "“new fingerprint” copied the old one");
      assert.ok(!fs.existsSync(path.join(profileDir(app, c.id), "data")), "a clone without data has a data folder");
      assert.ok((await history(c.id)).some((h) => h.kind === "cloned" && h.detail.from === src), "no “cloned” history entry");
    }
    assert.notEqual(fpHash(r.ids[0]), fpHash(r.ids[1]), "two copies got one fingerprint");
    const same = await app.invoke("profiles_clone", { input: { id: src, count: 1, namePattern: "{name} twin", copyData: false, newFingerprint: false } });
    const twin = await byId(same.ids[0]);
    assert.equal(twin.name, "Original twin");
    assert.equal(fpHash(twin.id), fpHash(src), "“same fingerprint” did not keep fingerprint.json");
    assert.deepEqual(twin.fingerprint, original.fingerprint);
  });

  it("switches a profile's engine and back: a fingerprint for the new engine each time (item 21, 18b)", async () => {
    const id = await createOne({ name: "Switcher" });
    const before = await byId(id);
    const r = await app.invoke("profiles_switch_engine", { ids: [id], engine: "camouwolf", version: null });
    assert.deepEqual(r.updated, [id], `switch failed: ${JSON.stringify(r)}`);
    const wolf = await byId(id);
    assert.equal(wolf.engine, "camouwolf");
    assert.equal(wolf.previousEngine, "camoucat");
    assert.equal(wolf.fingerprint.engine, "camouwolf");
    assert.match(wolf.fingerprint.userAgent, /Chrome\//);
    assert.ok((await history(id)).some((h) => h.kind === "engine" && h.detail.from === "camoucat" && h.detail.to === "camouwolf"));
    const back = await app.invoke("profiles_switch_engine", { ids: [id], engine: "camoucat", version: null });
    assert.deepEqual(back.updated, [id]);
    const cat = await byId(id);
    assert.equal(cat.engine, "camoucat");
    assert.match(cat.fingerprint.userAgent, /Firefox\//);
    assert.notDeepEqual(cat.fingerprint, before.fingerprint, "switching back reused the first fingerprint");
    assert.match(await errorOf(app.invoke("profiles_switch_engine", { ids: [id], engine: "netscape", version: null })), /unknown engine/);
  });

  it("groups: create, rename, reorder, delete moving the profiles or trashing them (item 24)", async () => {
    const g1 = await app.invoke("groups_save", { input: { name: "G one", color: "#ef4444" } });
    const g2 = await app.invoke("groups_save", { input: { name: "G two" } });
    const g3 = await app.invoke("groups_save", { input: { name: "G three" } });
    assert.match(await errorOf(app.invoke("groups_save", { input: { name: "   " } })), /needs a name/);
    const renamed = await app.invoke("groups_save", { input: { id: g1.id, name: "G one renamed", color: "#0ea5e9" } });
    assert.equal(renamed.id, g1.id);
    assert.deepEqual([renamed.name, renamed.color], ["G one renamed", "#0ea5e9"]);
    const inG1 = await createMany({ name: "in g1", groupId: g1.id }, 2, "in g1 {n}", 1);
    const inG3 = await createOne({ name: "in g3", groupId: g3.id });
    // Moving a profile between groups is an edit of its groupId; a group that does not exist is dropped.
    const moved = await app.invoke("profiles_update", { id: inG1[1], patch: { groupId: g2.id } });
    assert.equal(moved.groupId, g2.id);
    const nowhere = await app.invoke("profiles_update", { id: inG1[1], patch: { groupId: "no-such-group" } });
    assert.equal(nowhere.groupId, null, "a profile was filed in a group that does not exist");
    await app.invoke("profiles_update", { id: inG1[1], patch: { groupId: g1.id } });

    await app.invoke("groups_reorder", { ids: [g3.id, g2.id, g1.id] });
    const order = (await library()).groups.map((g) => g.id).filter((x) => [g1.id, g2.id, g3.id].includes(x));
    assert.deepEqual(order, [g3.id, g2.id, g1.id], "groups were not reordered");

    await app.invoke("groups_delete", { id: g1.id, moveTo: g2.id, trashProfiles: false });
    assert.ok(!(await library()).groups.some((g) => g.id === g1.id), "the deleted group is still there");
    for (const id of inG1) {
      const p = await byId(id);
      assert.equal(p.groupId, g2.id, "profiles of a deleted group did not move to the chosen group");
      assert.equal(p.deletedAt, null);
    }
    await app.invoke("groups_delete", { id: g3.id, moveTo: null, trashProfiles: true });
    const t = await byId(inG3);
    assert.ok(t.deletedAt, "“delete the group and its profiles” did not trash the profile");
    assert.equal(t.groupId, null);
    kept.group = { id: g2.id, members: inG1 };
  });

  it("tags rename and merge across profiles; custom statuses; pin (item 25)", async () => {
    const a = await createOne({ name: "tagged a", tags: ["Red", "Blue"] });
    const b = await createOne({ name: "tagged b", tags: ["red"] });
    const tag = await app.invoke("tags_save", { name: "Crimson", color: "#dc2626", oldName: "Red" });
    assert.deepEqual(tag, { name: "Crimson", color: "#dc2626" });
    assert.deepEqual((await byId(a)).tags, ["Crimson", "Blue"], "renaming a tag did not rename it on the profile");
    assert.deepEqual((await byId(b)).tags, ["Crimson"], "the rename is not case-insensitive");
    await app.invoke("tags_save", { name: "crimson", color: "#111111", oldName: "Blue" });
    const merged = (await byId(a)).tags;
    assert.equal(merged.length, 1, `renaming onto an existing tag should merge them: ${JSON.stringify(merged)}`);
    assert.equal((await library()).tags.filter((t) => t.name.toLowerCase() === "crimson").length, 1, "the library lists a merged tag twice");
    await app.invoke("tags_delete", { name: "CRIMSON" });
    assert.deepEqual((await byId(a)).tags, []);
    assert.deepEqual((await byId(b)).tags, []);
    assert.ok(!(await library()).tags.some((t) => t.name.toLowerCase() === "crimson"));

    const statuses = (await library()).statuses.map((s) => s.name);
    for (const s of ["New", "Active", "Warming up", "Banned"]) assert.ok(statuses.includes(s), `starter status ${s} missing (${statuses})`);
    const vip = await app.invoke("statuses_save", { input: { name: "VIP", color: "#123456" } });
    await app.invoke("profiles_update", { id: a, patch: { statusId: vip.id } });
    const recolored = await app.invoke("statuses_save", { input: { id: vip.id, name: "VIP gold", color: "#ffd700" } });
    assert.deepEqual([recolored.id, recolored.name, recolored.color], [vip.id, "VIP gold", "#ffd700"]);
    const bad = await app.invoke("statuses_save", { input: { name: "Odd color", color: "red" } });
    assert.match((await library()).statuses.find((s) => s.id === bad.id).color, /^#[0-9a-f]{6}$/i, "a status kept a color that is not #rrggbb");
    await app.invoke("statuses_reorder", { ids: [vip.id] });
    await app.invoke("statuses_delete", { id: vip.id });
    assert.equal((await byId(a)).statusId, null, "deleting a status left it on the profile");
    assert.ok(!(await library()).statuses.some((s) => s.id === vip.id));

    // Pin works on a locked profile too (it is filing, not a secret).
    const locked = await createOne({ name: "pin locked" }, { password: "pin-pass-1" });
    await app.invoke("profiles_lock", { ids: [locked] });
    const pinned = await app.invoke("profiles_update", { id: locked, patch: { pinned: true } });
    assert.equal(pinned.pinned, true);
    assert.match(await errorOf(app.invoke("profiles_update", { id: locked, patch: { name: "x" } })), /\[locked\]/, "a locked profile was renamed without its password");
    kept.pinned = locked;
  });

  it("trash, restore, delete forever and empty the trash (item 21)", async () => {
    const [a, b, c, d] = await createMany({ name: "trash" }, 4, "trash {n}", 1);
    const r = await app.invoke("profiles_trash", { ids: [a, b] });
    assert.deepEqual([...r.updated].sort(), [a, b].sort());
    assert.ok((await byId(a)).deletedAt, "trashed profile has no deletedAt");
    const inTrash = await app.api("GET", "/api/v1/profiles?trash=1");
    assert.ok(inTrash.items.some((p) => p.id === a), "the API does not list the trashed profile in the trash");
    assert.ok(!(await app.api("GET", "/api/v1/profiles")).items.some((p) => p.id === a), "a trashed profile is listed with the live ones");
    assert.match(await errorOf(app.api("POST", `/api/v1/profiles/${a}/start`, {})), /restore the profile from the trash first/);
    assert.ok((await history(a)).some((h) => h.kind === "trashed"));

    await app.invoke("profiles_restore", { ids: [a] });
    assert.equal((await byId(a)).deletedAt, null);
    assert.ok((await history(a)).some((h) => h.kind === "restored"));

    const gone = await app.invoke("profiles_delete", { ids: [b] });
    assert.deepEqual(gone.updated, [b]);
    assert.ok(!(await list()).some((p) => p.id === b), "a profile deleted forever is still listed");
    await waitUntil(() => !fs.existsSync(profileDir(app, b)) && !fs.readdirSync(path.join(app.data, "profiles")).some((n) => n.includes(b)), "the deleted profile's folder to go", 15_000);

    await app.invoke("profiles_trash", { ids: [c, d] });
    const emptied = await app.invoke("profiles_empty_trash");
    assert.ok(emptied.updated.includes(c) && emptied.updated.includes(d), `empty trash did not delete: ${JSON.stringify(emptied)}`);
    assert.ok(!(await list()).some((p) => p.deletedAt), "profiles left in the trash after emptying it");
    await waitUntil(() => !fs.existsSync(profileDir(app, c)) && !fs.existsSync(profileDir(app, d)), "the emptied profiles' folders to go", 15_000);
    assert.ok(fs.existsSync(profileDir(app, a)), "emptying the trash removed a restored profile");
  });
});

describe("profiles: 2FA codes and secrets on disk", { timeout: 300_000 }, () => {
  it("2FA codes match an independent RFC 6238 computation; otpauth:// links are read (item 30)", async () => {
    // The reference implementation here first passes RFC 6238's own vectors.
    const rfc = base32Encode(Buffer.from("12345678901234567890"));
    assert.equal(totp(rfc, { digits: 8, time: 59 }), "94287082");
    assert.equal(totp(base32Encode(Buffer.from("12345678901234567890123456789012")), { algorithm: "SHA256", digits: 8, time: 1111111109 }), "68084774");
    assert.equal(totp(base32Encode(Buffer.from("1234567890123456789012345678901234567890123456789012345678901234")), { algorithm: "SHA512", digits: 8, time: 2000000000 }), "38618901");

    const id = await createOne({ name: "2FA" });
    const plainSecret = base32Encode(crypto.randomBytes(20));
    const spaced = plainSecret.toLowerCase().replace(/(.{4})/g, "$1 ");
    await app.invoke("profiles_totp_add", { id, input: spaced, label: "Mail" });
    const s256 = base32Encode(crypto.randomBytes(32));
    const link = `otpauth://totp/ACME%20Co:john@example.com?secret=${s256}&issuer=ACME%20Co&algorithm=SHA256&digits=8&period=60`;
    await app.invoke("profiles_totp_add", { id, input: link, label: "" });
    const s512 = base32Encode(crypto.randomBytes(64));
    await app.invoke("profiles_totp_add", { id, input: `otpauth://totp/Bank?secret=${s512}&algorithm=SHA512&digits=7&period=45`, label: "Bank card" });

    const view = await byId(id);
    assert.deepEqual(
      view.totp.map((t) => [t.label, t.issuer, t.algorithm, t.digits, t.period]),
      [
        ["Mail", "", "SHA1", 6, 30],
        ["john@example.com", "ACME Co", "SHA256", 8, 60],
        ["Bank card", "", "SHA512", 7, 45],
      ],
      "otpauth link fields were not read",
    );
    assert.ok(view.totp.every((t) => !("secret" in t)), "the window is sent the 2FA secret");

    const specs = [
      { secret: plainSecret, algorithm: "SHA1", digits: 6, period: 30 },
      { secret: s256, algorithm: "SHA256", digits: 8, period: 60 },
      { secret: s512, algorithm: "SHA512", digits: 7, period: 45 },
    ];
    const t0 = Date.now() / 1000;
    const codes = await app.invoke("profiles_totp_codes", { id });
    const t1 = Date.now() / 1000;
    assert.equal(codes.length, 3);
    for (const [i, c] of codes.entries()) {
      const want = new Set([totp(specs[i].secret, { ...specs[i], time: t0 }), totp(specs[i].secret, { ...specs[i], time: t1 })]);
      assert.ok(want.has(c.code), `${c.label}: app gave ${c.code}, RFC 6238 gives ${[...want].join(" or ")}`);
      assert.ok(c.remaining >= 1 && c.remaining <= specs[i].period, `${c.label}: ${c.remaining} s left of a ${specs[i].period} s period`);
    }

    assert.match(await errorOf(app.invoke("profiles_totp_add", { id, input: "not base32 !!", label: "x" })), /\[bad_totp\]/);
    assert.match(await errorOf(app.invoke("profiles_totp_add", { id, input: `otpauth://hotp/x?secret=${plainSecret}&counter=1`, label: "x" })), /\[bad_totp\].*totp/);
    assert.match(await errorOf(app.invoke("profiles_totp_add", { id, input: `otpauth://totp/x?secret=${plainSecret}&digits=9`, label: "x" })), /\[bad_totp\]/);

    const removed = await app.invoke("profiles_totp_remove", { id, entry: view.totp[2].id });
    assert.equal(removed.totp.length, 2);
    kept.totp = { id, specs: specs.slice(0, 2) };
  });

  it("keeps proxy login, notes and 2FA secrets encrypted inside profile.json (item 29)", async () => {
    const token = crypto.randomBytes(5).toString("hex");
    const proxy = { kind: "http", host: "10.1.2.3", port: 3128, username: `user-${token}`, password: `pass-${token}`, config: "", certificates: [], proxyId: null, bypass: [], rotateEveryMin: 0, rotateGroup: null, rotateLink: false };
    const notes = `<p>private note ${token}</p>`;
    const id = await createOne({ name: "Sealed fields", proxy, notes });
    const secret = base32Encode(crypto.randomBytes(20));
    await app.invoke("profiles_totp_add", { id, input: secret, label: "x" });
    const raw = rawProfile(id);
    for (const [what, value] of [["proxy username", proxy.username], ["proxy password", proxy.password], ["notes", token], ["2FA secret", secret]]) {
      assert.ok(!raw.includes(value), `the ${what} is in plain text in profile.json`);
    }
    const disk = JSON.parse(raw);
    for (const v of [disk.proxy.username, disk.proxy.password, disk.notes, disk.totp[0].secret]) assert.match(v, /^vault1:/, "a secret field is not sealed with the vault");
    assert.equal(disk.proxy.host, "10.1.2.3", "the proxy host is not a secret and stays readable");
    const view = await byId(id);
    assert.deepEqual([view.proxy.username, view.proxy.password, view.notes], [proxy.username, proxy.password, notes]);
    kept.sealed = { id, proxy, notes, secret };
  });
});

describe("profiles: after a restart", { timeout: 600_000 }, () => {
  it("keeps everything, and empties profiles that sat in the trash past the retention (items 21, 22, 24, 25, 29, 30)", async () => {
    const [old, recent] = await createMany({ name: "aged" }, 2, "aged {n}", 1);
    await app.invoke("profiles_trash", { ids: [old, recent] });
    await app.invoke("update_settings", { patch: { trashRetentionDays: 30 } });
    await app.quit();
    // Age the two trash entries as if 40 and 5 days had passed.
    for (const [id, days] of [[old, 40], [recent, 5]]) {
      const file = path.join(profileDir(app, id), "profile.json");
      const p = readJson(file);
      p.deletedAt = new Date(Date.now() - days * 86_400_000).toISOString();
      fs.writeFileSync(file, JSON.stringify(p, null, 2));
    }
    await reopen(app);

    await waitUntil(async () => !(await list()).some((p) => p.id === old), "the profile 40 days in the trash to be deleted", 30_000);
    await waitUntil(() => !fs.existsSync(profileDir(app, old)), "its folder to go", 15_000);
    const r = (await list()).find((p) => p.id === recent);
    assert.ok(r?.deletedAt, "a profile 5 days in the trash was deleted or restored by a 30-day retention");

    if (kept.bulk) assert.deepEqual((await Promise.all(kept.bulk.map(byId))).map((p) => p.name), ["Shop-08", "Shop-09", "Shop-10"]);
    if (kept.template) {
      const t = (await library()).templates.find((x) => x.id === kept.template.id);
      assert.ok(t, "the template is gone after a restart");
      assert.equal(t.settings.proxy.password, kept.template.secret, "the template's proxy password did not survive a restart");
    }
    if (kept.edited) {
      const p = await byId(kept.edited.id);
      assert.equal(p.notes, kept.edited.notes, "rich-text notes changed after a restart");
      assert.equal(p.pinned, true);
      assert.equal(p.os, kept.edited.os);
      assert.equal(p.name, "Edited name");
    }
    if (kept.group) {
      assert.ok((await library()).groups.some((g) => g.id === kept.group.id));
      for (const id of kept.group.members) assert.equal((await byId(id)).groupId, kept.group.id);
    }
    if (kept.pinned) {
      const p = await byId(kept.pinned);
      assert.equal(p.pinned, true);
      assert.equal(p.sealed, true, "a locked profile is open after a restart without its password");
    }
    if (kept.sealed) {
      const p = await byId(kept.sealed.id);
      assert.equal(p.proxy.password, kept.sealed.proxy.password, "the sealed proxy password is lost after a restart");
      assert.equal(p.notes, kept.sealed.notes, "the sealed notes are lost after a restart");
    }
    if (kept.totp) {
      const t0 = Date.now() / 1000;
      const codes = await app.invoke("profiles_totp_codes", { id: kept.totp.id });
      const t1 = Date.now() / 1000;
      for (const [i, c] of codes.entries()) {
        const s = kept.totp.specs[i];
        assert.ok([totp(s.secret, { ...s, time: t0 }), totp(s.secret, { ...s, time: t1 })].includes(c.code), "2FA codes are wrong after a restart");
      }
    }
  });
});
