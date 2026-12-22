// PLAN group H, items 70-73: the extension library. Tiny test extensions
// (a Manifest V3 Chromium one packed as a signed .crx, Firefox ones packed as
// .xpi, a .zip and an unpacked folder) whose content scripts mark a local
// page with "<version>|<extension id>", so a launched profile proves which
// extensions really run, in which version and under which identity.
// Also: switching off, replacing with a new version (update), deleting, risk
// flags in the profile check, and one read-only search of addons.mozilla.org.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  chromeIdOf,
  chromiumExtension,
  crx3,
  crxKey,
  firefoxExtension,
  markerOn,
  startAppRetry,
  stepLog,
  testSite,
  withProfile,
  writeFolder,
  zip,
} from "./cookies-ext-lib.mjs";

const log = stepLog("extensions");
let app;
let web;
let pkg; // where the test packages are
const files = {};
const key = crxKey();
const CHROME_ID = chromeIdOf(key.publicDer);
const GECKO_ID = "ce-marker@cookies-ext.test";
/** Markers whose extensions count their runs in storage.local. */
const COUNTING = ["ce-wolf", "ce-cat"];

before(async () => {
  app = await startAppRetry({ name: "cookies-ext-ext" });
  web = await testSite();
  pkg = path.join(app.work, "packages");
  fs.mkdirSync(pkg, { recursive: true });
  const put = (name, buf) => {
    const f = path.join(pkg, name);
    fs.writeFileSync(f, buf);
    return f;
  };
  // update_url must go: Chromium would try to update an unpacked extension with it.
  const wolf = (version) => chromiumExtension({ name: "CE Marker", version, marker: "ce-wolf", counter: true, extra: { update_url: "https://example.invalid/updates.xml" } });
  files.wolfCrx = put("marker.crx", crx3(zip(wolf("1.0.0")), key));
  files.wolfCrx2 = put("marker-1.1.0.crx", crx3(zip(wolf("1.1.0")), key));
  files.catXpi = put("marker-cat.xpi", zip(firefoxExtension({ name: "CE Marker Cat", marker: "ce-cat", geckoId: GECKO_ID, counter: true })));
  files.noIdXpi = put("noid.xpi", zip(firefoxExtension({ name: "CE No Id", marker: "ce-noid" })));
  files.noIdXpi2 = put("noid-2.0.0.xpi", zip(firefoxExtension({ name: "CE No Id", version: "2.0.0", marker: "ce-noid" })));
  files.groupZip = put("group-wolf.zip", zip(chromiumExtension({ name: "CE Group Wolf", marker: "ce-gwolf" })));
  files.groupZip2 = put("group-wolf-2.0.0.zip", zip(chromiumExtension({ name: "CE Group Wolf", version: "2.0.0", marker: "ce-gwolf" })));
  files.catFolder = writeFolder(path.join(pkg, "folder-cat"), firefoxExtension({ name: "CE Folder", marker: "ce-folder", geckoId: "ce-folder@cookies-ext.test" }));
  files.mv2Zip = put("mv2-wolf.zip", zip(chromiumExtension({ name: "CE Old MV2", marker: "ce-mv2", manifestVersion: 2 })));
  files.swOnly = writeFolder(
    path.join(pkg, "sw-only"),
    { ...firefoxExtension({ name: "CE Worker Only", marker: "ce-sw", geckoId: "ce-sw@cookies-ext.test", extra: { manifest_version: 3, background: { service_worker: "sw.js" } } }), "sw.js": "" },
  );
  files.junk = put("notes.txt", "not an extension");
  log(`app ready; packages in ${pkg}; expected Chrome id ${CHROME_ID}`);
});

after(async () => {
  await web?.close();
  await app?.stop();
});

async function explained(name, body) {
  try {
    return await body();
  } catch (e) {
    await app.screenshot(name).catch(() => {});
    e.message = `${e.message}\n${app.logs(3000)}`;
    throw e;
  }
}

const add = (p, more = {}) => app.invoke("extensions_add", { input: { source: "file", ref: "", path: p, engine: null, replace: null, ...more } });
const listExt = async () => Object.fromEntries((await app.invoke("extensions_list")).map((e) => [e.id, e]));
const manifestOf = (e) => JSON.parse(fs.readFileSync(path.join(app.data, e.dir, "manifest.json"), "utf8"));
const page = (tag) => `${web.url}/ext-${tag}-${Math.random().toString(36).slice(2, 8)}`;

/** Opens the profile, visits a page, returns the markers found ({marker: value|null}). */
async function markersIn(profileId, markers, tag, { present = markers[0] } = {}) {
  return withProfile(app, profileId, async ({ page: tab }) => {
    await tab.goto(page(tag));
    const out = {};
    // The first marker expected shows that content scripts ran; the others then get a short wait.
    let first = present ? await markerOn(tab, present, 10_000) : null;
    if (present && first === null) {
      // Camoucat installs its add-ons just after startup: a page that loaded first has no content scripts.
      log(`${tag}: no ${present} on the first page; loading another`);
      await tab.goto(page(`${tag}-again`));
      first = await markerOn(tab, present, 15_000);
    }
    for (const m of markers) out[m] = m === present ? first : await markerOn(tab, m, present && first ? 3000 : 10_000);
    // The counting extensions write their count after a storage round trip: wait for it.
    for (const m of markers.filter((x) => COUNTING.includes(x) && out[x])) {
      const n = await markerOn(tab, `${m}-n`, 10_000);
      if (n !== null) out[`${m}-n`] = n;
    }
    return out;
  });
}

const E = {}; // the library entries the tests add

describe("the extension library (70-73)", { timeout: 1_200_000 }, () => {
  it("adds a signed .crx, .xpi files, a .zip and an unpacked folder, each for its browser and with a fixed identity", () =>
    explained("add", async () => {
      E.wolf = await add(files.wolfCrx);
      assert.deepEqual(
        { engine: E.wolf.engine, source: E.wolf.source, version: E.wolf.version, mv: E.wolf.manifestVersion, chromeId: E.wolf.chromeId, storeId: E.wolf.storeId, fits: E.wolf.fitsEngine, enabled: E.wolf.enabled, autoUpdate: E.wolf.autoUpdate },
        { engine: "camouwolf", source: "file", version: "1.0.0", mv: 3, chromeId: CHROME_ID, storeId: CHROME_ID, fits: true, enabled: true, autoUpdate: false },
        "a .crx is a Camouwolf extension and keeps the id its key gives it",
      );
      const wm = manifestOf(E.wolf);
      assert.equal(wm.key, key.publicDer.toString("base64"), "the unpacked manifest carries the .crx key, so Chromium gives it the same id");
      assert.equal(wm.update_url, undefined, "update_url is removed");
      assert.equal(E.wolf.filePath, files.wolfCrx);
      assert.ok(E.wolf.permissions.includes("storage"));

      E.cat = await add(files.catXpi);
      assert.deepEqual({ engine: E.cat.engine, geckoId: E.cat.geckoId, storeId: E.cat.storeId, fits: E.cat.fitsEngine }, { engine: "camoucat", geckoId: GECKO_ID, storeId: GECKO_ID, fits: true }, "an .xpi is a Camoucat extension with its own add-on id");

      E.noId = await add(files.noIdXpi);
      assert.equal(E.noId.engine, "camoucat");
      assert.match(E.noId.geckoId ?? "", /^\{[0-9a-f-]{36}\}$/, "an add-on without an id gets one");
      assert.equal(manifestOf(E.noId).browser_specific_settings?.gecko?.id, E.noId.geckoId, "written into its manifest");

      E.group = await add(files.groupZip);
      assert.equal(E.group.engine, "camouwolf", "a .zip is taken as a Chromium extension");
      assert.match(E.group.chromeId ?? "", /^[a-p]{32}$/, "a package without a key gets a key and an id");
      assert.equal(chromeIdOf(Buffer.from(manifestOf(E.group).key, "base64")), E.group.chromeId);

      E.folder = await add(files.catFolder);
      assert.deepEqual({ engine: E.folder.engine, geckoId: E.folder.geckoId }, { engine: "camoucat", geckoId: "ce-folder@cookies-ext.test" }, "a folder with Firefox settings is a Camoucat extension");

      E.mv2 = await add(files.mv2Zip);
      assert.equal(E.mv2.fitsEngine, false, "Manifest V2 is flagged: Camouwolf runs only MV3");
      E.sw = await add(files.swOnly);
      assert.deepEqual({ engine: E.sw.engine, fits: E.sw.fitsEngine }, { engine: "camoucat", fits: false }, "a service-worker-only MV3 add-on is flagged for Camoucat");

      for (const e of Object.values(E)) assert.ok(fs.existsSync(path.join(app.data, e.dir, "manifest.json")), `${e.name} is unpacked in the data folder (${e.dir})`);
      const listed = await listExt();
      assert.equal(Object.keys(listed).length, Object.keys(E).length, "all are in the library");
      const viaApi = await app.api("GET", "/api/v1/extensions");
      assert.deepEqual(viaApi.items.map((e) => e.id).sort(), Object.keys(listed).sort(), "the API lists the same library");
    }));

  it("refuses the same file twice, files that are not extensions, and bad paths, with reasons", () =>
    explained("refuse", async () => {
      assert.ok(E.wolf, "needs the entries of the test before");
      await assert.rejects(add(files.wolfCrx), /exists.*in the library already/);
      await assert.rejects(add(files.junk), /choose a \.crx, \.xpi or \.zip file/);
      await assert.rejects(add(path.join(pkg, "missing.crx")), /the file is gone/);
      await assert.rejects(add("relative/thing.crx"), /absolute/);
      await assert.rejects(app.invoke("extensions_add", { input: { source: "ftp", ref: "", path: files.wolfCrx } }), /source must be cws, amo or file/);
      assert.equal((await app.invoke("extensions_list")).length, Object.keys(E).length, "nothing was added");
    }));

  let g;
  let wolfP;
  let wolfInGroup;
  let catP;
  const first = {};

  it("runs the extensions given to a profile and to its group, each in its own browser, under its own id", () =>
    explained("run", async () => {
      g = await app.invoke("groups_save", { input: { name: "Extension group" } });
      wolfP = await app.createProfile({ name: "Ext wolf", engine: "camouwolf" });
      wolfInGroup = await app.createProfile({ name: "Ext wolf in group", engine: "camouwolf", groupId: g.id });
      catP = await app.createProfile({ name: "Ext cat in group", engine: "camoucat", groupId: g.id });

      const direct = await app.invoke("extensions_assign", { input: { ids: [E.wolf.id], profileIds: [wolfP.id, catP.id], groupIds: [], mode: "add" } });
      assert.deepEqual({ updated: direct.updated, skipped: direct.skipped }, { updated: [wolfP.id], skipped: [catP.id] }, "a Camoucat profile does not take a Chromium extension");
      await app.invoke("extensions_assign", { input: { ids: [E.cat.id, E.group.id], profileIds: [], groupIds: [g.id], mode: "add" } });
      await app.invoke("extensions_assign", { input: { ids: [E.noId.id, E.folder.id], profileIds: [catP.id], groupIds: [], mode: "add" } });

      const lib = await listExt();
      assert.deepEqual({ profiles: lib[E.wolf.id].profiles, groups: lib[E.wolf.id].groups }, { profiles: 1, groups: [] });
      assert.deepEqual({ profiles: lib[E.cat.id].profiles, groups: lib[E.cat.id].groups }, { profiles: 0, groups: [g.id] });
      assert.deepEqual((await app.profile(wolfP.id)).extensions, [E.wolf.id]);

      const w = await markersIn(wolfP.id, ["ce-wolf", "ce-gwolf"], "wolf");
      assert.equal(w["ce-wolf"], `1.0.0|${CHROME_ID}`, "the .crx runs in Camouwolf under the id of its key");
      assert.equal(w["ce-gwolf"], null, "the group's extension does not run in a profile outside the group");
      first.wolfN = Number(w["ce-wolf-n"]);
      assert.ok(first.wolfN >= 1, `the extension can use its storage (${w["ce-wolf-n"]})`);

      const wg = await markersIn(wolfInGroup.id, ["ce-gwolf", "ce-wolf"], "wolf-group");
      assert.equal(wg["ce-gwolf"], `1.0.0|${E.group.chromeId}`, "a group's extension runs in its Camouwolf profile");
      assert.equal(wg["ce-wolf"], null, "an extension given to another profile does not");

      const c = await markersIn(catP.id, ["ce-cat", "ce-noid", "ce-folder", "ce-gwolf"], "cat");
      assert.deepEqual(
        { cat: c["ce-cat"], noid: c["ce-noid"], folder: c["ce-folder"], gwolf: c["ce-gwolf"] },
        { cat: `1.0.0|${GECKO_ID}`, noid: `1.0.0|${E.noId.geckoId}`, folder: "1.0.0|ce-folder@cookies-ext.test", gwolf: null },
        "Camoucat runs the group's Firefox add-on and its own two, not the group's Chromium one",
      );
      first.catN = Number(c["ce-cat-n"]);
      assert.ok(first.catN >= 1, `the add-on can use its storage (${c["ce-cat-n"]})`);
    }));

  it("an extension keeps its own data (storage.local) when the profile is closed and opened again", () =>
    explained("keep-data", async () => {
      assert.ok(first.wolfN && first.catN, "needs the runs of the test before");
      const w = await markersIn(wolfP.id, ["ce-wolf"], "wolf-again");
      const c = await markersIn(catP.id, ["ce-cat"], "cat-again");
      const lost = [];
      if (!(Number(w["ce-wolf-n"]) > first.wolfN)) lost.push(`Camouwolf: count ${first.wolfN} before, ${w["ce-wolf-n"]} after the restart`);
      if (!(Number(c["ce-cat-n"]) > first.catN)) lost.push(`Camoucat: count ${first.catN} before, ${c["ce-cat-n"]} after the restart`);
      assert.deepEqual(lost, [], "the extension's saved data must survive closing the profile");
    }));

  it("a switched-off extension does not load; switched on again it does", () =>
    explained("disable", async () => {
      await app.invoke("extensions_assign", { input: { ids: [E.group.id], profileIds: [wolfP.id], groupIds: [], mode: "add" } });
      await app.invoke("extensions_set", { input: { ids: [E.wolf.id], enabled: false } });
      assert.equal((await listExt())[E.wolf.id].enabled, false);
      const off = await markersIn(wolfP.id, ["ce-gwolf", "ce-wolf"], "off");
      assert.ok(off["ce-gwolf"], "the other extension ran, so content scripts work");
      assert.equal(off["ce-wolf"], null, "the switched-off extension did not run");
      await app.invoke("extensions_set", { input: { ids: [E.wolf.id], enabled: true } });
      await app.invoke("extensions_assign", { input: { ids: [E.group.id], profileIds: [wolfP.id], groupIds: [], mode: "remove" } });
      assert.deepEqual((await app.profile(wolfP.id)).extensions, [E.wolf.id], "taken away from the profile again");
    }));

  it("replacing an extension with a newer file updates it in place: same id, same data, new version (72)", () =>
    explained("update", async () => {
      const oldDir = E.wolf.dir;
      const up = await add(files.wolfCrx2, { replace: E.wolf.id });
      assert.deepEqual({ id: up.id, version: up.version, chromeId: up.chromeId }, { id: E.wolf.id, version: "1.1.0", chromeId: CHROME_ID }, "same entry, new version");
      assert.equal(up.previousDir, oldDir, "the old folder is kept for a profile still open");
      assert.notEqual(up.dir, oldDir);
      assert.equal(up.filePath, files.wolfCrx2);
      const w = await markersIn(wolfP.id, ["ce-wolf"], "updated");
      assert.equal(w["ce-wolf"], `1.1.0|${CHROME_ID}`, "the profile runs the new version under the same id");
      assert.ok(Number(w["ce-wolf-n"]) > first.wolfN, `the extension's data survived the update (count ${first.wolfN} before, ${w["ce-wolf-n"]} after)`);

      const g2 = await add(files.groupZip2, { replace: E.group.id });
      assert.deepEqual({ version: g2.version, chromeId: g2.chromeId }, { version: "2.0.0", chromeId: E.group.chromeId }, "a .zip without a key keeps the key it was given");
      const n2 = await add(files.noIdXpi2, { replace: E.noId.id });
      assert.deepEqual({ version: n2.version, geckoId: n2.geckoId }, { version: "2.0.0", geckoId: E.noId.geckoId }, "an add-on without an id keeps the id it was given");
      const c = await markersIn(catP.id, ["ce-noid"], "noid-updated");
      assert.equal(c["ce-noid"], `2.0.0|${E.noId.geckoId}`, "Camoucat runs the new version under the same id");
      Object.assign(E.wolf, up);
    }));

  it("store updates: entries from files are never checked or auto-updated (72)", () =>
    explained("updates", async () => {
      assert.deepEqual(await app.invoke("extensions_check_updates", { ids: null }), [], "nothing to ask a store about");
      await app.invoke("extensions_set", { input: { ids: [E.wolf.id], autoUpdate: true, name: "  CE Marker renamed  " } });
      const e = (await listExt())[E.wolf.id];
      assert.equal(e.autoUpdate, false, "auto-update cannot be switched on for a file");
      assert.equal(e.name, "CE Marker renamed", "renamed (trimmed)");
      assert.equal(e.updateAvailable, false);
      assert.deepEqual(await app.invoke("extensions_update", { ids: [E.wolf.id] }), { updated: [], failed: [] });
    }));

  it("flags extensions that can take traffic past the profile's proxy, in the library and in the profile check (73)", () =>
    explained("risks", async () => {
      const risky = {
        proxy: chromiumExtension({ name: "CE Proxy Switch", marker: "r1", permissions: ["proxy"] }),
        vpnProvider: chromiumExtension({ name: "CE Tunnel", marker: "r2", permissions: ["vpnProvider"] }),
        privacy: chromiumExtension({ name: "CE Leak Guard", marker: "r3", permissions: ["privacy"] }),
        native: chromiumExtension({ name: "CE Native Helper", marker: "r4", permissions: ["nativeMessaging"] }),
        traffic: chromiumExtension({ name: "CE Traffic", marker: "r5", permissions: ["webRequest", "declarativeNetRequest"], hostPermissions: ["<all_urls>"] }),
        optional: chromiumExtension({ name: "CE Maybe Proxy", marker: "r6", extra: { optional_permissions: ["proxy", "privacy"] } }),
        vpnName: firefoxExtension({ name: "CE Free VPN", marker: "r7", geckoId: "ce-vpn@cookies-ext.test", description: "Unblock any site" }),
        plain: chromiumExtension({ name: "CE Plain", marker: "r8" }),
      };
      const R = {};
      for (const [k, filesOf] of Object.entries(risky)) R[k] = await add(writeFolder(path.join(pkg, `risk-${k}`), filesOf));
      const risks = Object.fromEntries(Object.entries(R).map(([k, e]) => [k, e.risks]));
      assert.deepEqual(risks, {
        proxy: [{ code: "proxy", level: "high" }],
        vpnProvider: [{ code: "proxy", level: "high" }],
        privacy: [{ code: "privacy", level: "medium" }],
        native: [{ code: "native", level: "medium" }],
        traffic: [{ code: "all_traffic", level: "low" }],
        optional: [{ code: "proxy", level: "high", optional: true }, { code: "privacy", level: "medium", optional: true }],
        vpnName: [{ code: "vpn_like", level: "medium" }],
        plain: [],
      });

      const proxy = { kind: "http", host: "127.0.0.1", port: 9 };
      const wolfProxied = await app.createProfile({ name: "Risky wolf", engine: "camouwolf", proxy });
      const wolfDirect = await app.createProfile({ name: "Risky wolf direct", engine: "camouwolf" });
      const catProxied = await app.createProfile({ name: "Risky cat", engine: "camoucat", proxy });
      const wolfIds = ["proxy", "vpnProvider", "privacy", "native", "traffic", "optional", "plain"].map((k) => R[k].id);
      await app.invoke("extensions_assign", { input: { ids: wolfIds, profileIds: [wolfProxied.id, wolfDirect.id], groupIds: [], mode: "add" } });
      await app.invoke("extensions_assign", { input: { ids: [R.vpnName.id], profileIds: [catProxied.id], groupIds: [], mode: "add" } });

      const issues = async (id) =>
        ((await app.invoke("profile_check", { id, lookup: false })).issues ?? [])
          .filter((i) => i.code.startsWith("extension_"))
          .map((i) => `${i.level} ${i.code} ${i.params?.name}`)
          .sort();
      assert.deepEqual(
        await issues(wolfProxied.id),
        ["warn extension_native CE Native Helper", "warn extension_privacy CE Leak Guard", "warn extension_proxy CE Maybe Proxy", "warn extension_proxy CE Proxy Switch", "warn extension_proxy CE Tunnel"],
        "with a proxy: proxy, privacy and native extensions are warned about (an optional proxy permission too); low risks only in the library",
      );
      assert.deepEqual(await issues(wolfDirect.id), [], "without a proxy there is nothing to bypass");
      assert.deepEqual(await issues(catProxied.id), ["warn extension_vpn_like CE Free VPN"], "a VPN-looking add-on in Camoucat");
      await app.invoke("extensions_set", { input: { ids: [R.privacy.id, R.native.id], enabled: false } });
      assert.deepEqual(await issues(wolfProxied.id), ["warn extension_proxy CE Maybe Proxy", "warn extension_proxy CE Proxy Switch", "warn extension_proxy CE Tunnel"], "switched-off extensions do not count");
      Object.assign(E, Object.fromEntries(Object.entries(R).map(([k, e]) => [`risk_${k}`, e])));
    }));

  it("deleting: refused while a profile that uses it is open, then gone from the library, profiles, groups and disk", () =>
    explained("delete", async () => {
      const dir = path.join(app.data, "extensions", E.wolf.id);
      assert.ok(fs.existsSync(dir));
      await withProfile(app, wolfP.id, async () => {
        await assert.rejects(app.invoke("extensions_delete", { ids: [E.wolf.id] }), /close the profiles that use it first: Ext wolf/);
      });
      assert.ok((await listExt())[E.wolf.id], "still there after the refusal");
      assert.equal(await app.invoke("extensions_delete", { ids: [E.wolf.id, E.cat.id] }), 2);
      const lib = await listExt();
      assert.ok(!lib[E.wolf.id] && !lib[E.cat.id], "gone from the library");
      assert.deepEqual((await app.profile(wolfP.id)).extensions, [], "taken from the profile");
      const group = (await app.invoke("library_get")).groups.find((x) => x.id === g.id);
      assert.deepEqual(group.extensions, [E.group.id], "taken from the group");
      assert.ok(!fs.existsSync(dir), "its files are deleted");
      assert.ok(!fs.existsSync(path.join(app.data, "extensions", E.cat.id)));
      const w = await markersIn(wolfP.id, ["ce-wolf"], "deleted", { present: null });
      assert.equal(w["ce-wolf"], null, "the profile no longer runs it");
    }));

  it("searches addons.mozilla.org (read-only, needs the internet)", async (t) => {
    let r;
    try {
      r = await app.invoke("extensions_search", { query: "ublock origin", page: 1 });
    } catch (e) {
      if (/fetch|network|ENOTFOUND|EAI_AGAIN|ECONN|timed? ?out|certificate/i.test(String(e.message))) return t.skip(`no internet: ${String(e.message).slice(0, 120)}`);
      throw e;
    }
    assert.ok(r.count > 0 && r.results.length > 0, JSON.stringify(r).slice(0, 300));
    const ubo = r.results.find((x) => x.guid === "uBlock0@raymondhill.net");
    assert.ok(ubo, `uBlock Origin is found: ${r.results.map((x) => x.guid).join(", ")}`);
    assert.ok(ubo.fileUrl.startsWith("https://") && ubo.version, "with a file to fetch and a version");
  });
});
