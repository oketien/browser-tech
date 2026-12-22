// PLAN group G, items 64-67: a profile's cookies, read and written by the
// app while the profile is closed (straight into the browser's own cookie
// database, or queued for the next launch) or open (through the browser),
// checked against what the real Camoucat and Camouwolf send to a local site.
// Also import/export in every format the importer reads, copying between
// profiles (across engines), the sign-in check and the API's cookie routes.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { byName, canServePlainHttp, cookie, DAY, nowS, plainHttpSite, profileDataDir, seenCookies, startAppRetry, stepLog, testSite, withProfile } from "./cookies-ext-lib.mjs";

const log = stepLog("cookies");
// The plain http site needs a non-loopback address of this machine (the docker bridge).
const PLAIN_HOST = "172.17.0.1";
const NO_PLAIN = (await canServePlainHttp(PLAIN_HOST)) ? false : `no ${PLAIN_HOST} on this machine for a plain http site`;
let app;
let web;
let plain;

before(async () => {
  app = await startAppRetry({ name: "cookies-ext-cookies" });
  web = await testSite();
  plain = NO_PLAIN ? null : await plainHttpSite(PLAIN_HOST);
  log(`app ready; site ${web.url}; plain http site ${plain?.url ?? "(none)"}`);
});

after(async () => {
  await web?.close();
  await plain?.close();
  await app?.stop();
});

const list = async (id, expired = true) => app.invoke("cookies_list", { id, expired });
const write = (id, change) => app.invoke("cookies_write", { id, change });
const names = (l) => l.cookies.map((c) => c.name).sort();

/** Runs `body`; on failure adds the app's logs and a screenshot of the window. */
async function explained(name, body) {
  try {
    return await body();
  } catch (e) {
    await app.screenshot(name).catch(() => {});
    e.message = `${e.message}\n${app.logs(3000)}`;
    throw e;
  }
}

for (const engine of ["camoucat", "camouwolf"]) {
  describe(`${engine}: cookies of a closed profile`, { timeout: 420_000 }, () => {
    let p;

    it("queues cookies for a profile never opened, and its browser sends them at the first launch", () =>
      explained(`${engine}-queue`, async () => {
        p = await app.createProfile({ name: `Cookies ${engine}`, engine });
        assert.deepEqual(await list(p.id), { cookies: [], live: false, warnings: [] }, "a new profile has no cookies");

        const r = await write(p.id, {
          set: [cookie("q_p", "queuedPersistent"), cookie("q_s", "queuedSession", { expires: -1 }), cookie("q_dot", "dotDomain", { domain: ".127.0.0.1" })],
        });
        assert.deepEqual({ set: r.set, queued: r.queued, failed: r.failed, live: r.live }, { set: 3, queued: 3, failed: 0, live: false }, "no cookie file yet: all three wait for the launch");
        const queued = byName((await list(p.id)).cookies);
        assert.deepEqual(Object.keys(queued).sort(), ["q_dot", "q_p", "q_s"]);
        assert.ok(Object.values(queued).every((c) => c.queued === true), "listed as queued");
        assert.equal(queued.q_dot.domain, "127.0.0.1", "a domain cookie on an IP address becomes a host cookie");
        const importFile = path.join(profileDataDir(app, p.id), "camou-import.json");
        assert.ok(fs.existsSync(importFile), "the queue file is in the data folder");

        await withProfile(app, p.id, async ({ page }) => {
          const first = await seenCookies(page, web, "queued");
          assert.deepEqual(
            { q_p: first.header.q_p, q_s: first.header.q_s, q_dot: first.header.q_dot },
            { q_p: "queuedPersistent", q_s: "queuedSession", q_dot: "dotDomain" },
            `the browser sends the queued cookies (Cookie: ${first.rawHeader})`,
          );
          assert.ok(!fs.existsSync(importFile), "the queue file is used up by the launch");

          // The site sets its own: two by header (one HttpOnly), two from script.
          await page.goto(`${web.url}/set-cookies`);
          await page.waitForFunction(() => document.title === "set-done");
          const after = await seenCookies(page, web, "page-set");
          for (const [k, v] of Object.entries({ srv_p: "fromServer", srv_s: "sessionServer", js_p: "fromScript", js_s: "sessionScript" })) {
            assert.equal(after.header[k], v, `the browser keeps the site's cookie ${k}`);
          }
          assert.equal(after.doc.srv_p, undefined, "HttpOnly stays out of document.cookie");

          const live = await list(p.id);
          assert.equal(live.live, true, "read from the running browser");
          const lc = byName(live.cookies);
          for (const k of ["q_p", "q_s", "q_dot", "srv_p", "srv_s", "js_p", "js_s"]) assert.ok(lc[k], `the open profile lists ${k}`);
          assert.equal(lc.srv_p.httpOnly, true);
        });

        const closed = await list(p.id);
        assert.equal(closed.live, false, "read from the data folder after closing");
        assert.deepEqual(closed.warnings, [], "no read warnings");
        const cc = byName(closed.cookies);
        for (const [k, v] of Object.entries({ q_p: "queuedPersistent", q_dot: "dotDomain", srv_p: "fromServer", js_p: "fromScript" })) {
          assert.equal(cc[k]?.value, v, `the page's or queued persistent cookie ${k} is listed after the browser closed`);
          assert.ok(!cc[k].queued, `${k} is in the browser's own file now`);
        }
        assert.equal(cc.srv_p.httpOnly, true, "HttpOnly read back from disk");
        assert.ok(Math.abs(cc.srv_p.expires - (nowS() + 30 * DAY)) < 600, `Max-Age=30 days read back as an expiry (${cc.srv_p.expires})`);
      }));

    it("edits, deletes and adds cookies in the closed browser's own file, and the browser sends exactly those", () =>
      explained(`${engine}-disk`, async () => {
        assert.ok(p, "needs the profile of the test before");
        const cc = byName((await list(p.id)).cookies);
        const r = await write(p.id, {
          set: [
            { ...cc.srv_p, value: "edited" },
            cookie("w_p", "writtenPersistent", { httpOnly: true, sameSite: "Strict" }),
            cookie("w_s", "writtenSession", { expires: -1 }),
            cookie("w_exp", "writtenExpired", { expires: nowS() - DAY }),
          ],
          remove: [{ name: "js_p", domain: cc.js_p.domain, path: cc.js_p.path }],
        });
        assert.deepEqual(
          { set: r.set, removed: r.removed, queued: r.queued, failed: r.failed, live: r.live },
          { set: 4, removed: 1, queued: 1, failed: 0, live: false },
          "three written to the file, the session cookie queued, one removed",
        );
        const all = byName((await list(p.id, true)).cookies);
        assert.equal(all.srv_p.value, "edited");
        assert.equal(all.js_p, undefined, "deleted");
        assert.equal(all.w_exp?.value, "writtenExpired", "expired cookies are listed when asked for");
        assert.equal(all.w_s?.queued, true, "a closed profile's session cookie waits in the queue");
        const fresh = names(await list(p.id, false));
        assert.ok(!fresh.includes("w_exp") && fresh.includes("w_p"), `without expired: ${fresh}`);

        await withProfile(app, p.id, async ({ page }) => {
          const seen = await seenCookies(page, web, "disk");
          assert.equal(seen.header.srv_p, "edited", `the edited value reaches the site (Cookie: ${seen.rawHeader})`);
          assert.equal(seen.header.w_p, "writtenPersistent", "a cookie written into the file reaches the site");
          assert.equal(seen.header.w_s, "writtenSession", "the queued session cookie reaches the site");
          assert.equal(seen.header.js_p, undefined, "the deleted cookie is gone from the browser");
          assert.equal(seen.header.w_exp, undefined, "the browser drops an expired cookie");
          assert.equal(seen.doc.w_p, undefined, "HttpOnly written to disk stays HttpOnly");
          assert.equal(seen.doc.w_s, "writtenSession");

          // Open profile: changes go through the browser and count at once.
          const lr = await write(p.id, { set: [cookie("l_p", "livePersistent")], remove: [{ name: "w_p", domain: "127.0.0.1", path: "/" }] });
          assert.deepEqual({ set: lr.set, removed: lr.removed, live: lr.live, failed: lr.failed }, { set: 1, removed: 1, live: true, failed: 0 });
          const now = await seenCookies(page, web, "live");
          assert.equal(now.header.l_p, "livePersistent", "a cookie added to the open profile reaches the site at once");
          assert.equal(now.header.w_p, undefined, "a cookie deleted from the open profile is gone at once");
        });

        const closed = byName((await list(p.id)).cookies);
        assert.equal(closed.l_p?.value, "livePersistent", "a cookie added while open stays after closing");
        assert.equal(closed.w_p, undefined, "a cookie deleted while open stays deleted");
        assert.equal(closed.srv_p?.value, "edited");

        // The browser may drop w_exp itself (Chromium does when it loads): write expired ones now.
        await write(p.id, { set: [cookie("x_exp", "old", { expires: nowS() - DAY }), cookie("x_exp2", "old", { domain: "other.test", expires: nowS() - 3600 })] });
        assert.deepEqual(names(await list(p.id, true)).filter((n) => n.startsWith("x_exp")), ["x_exp", "x_exp2"], "expired cookies on disk are listed when asked for");
        const cleared = await write(p.id, { clear: "expired" });
        assert.ok(cleared.removed >= 2, `"clear expired" removes them (${JSON.stringify(cleared)})`);
        const left = await list(p.id, true);
        assert.deepEqual(left.cookies.filter((c) => c.expires > 0 && c.expires < nowS()).map((c) => c.name), [], "no expired cookie left");
        assert.equal(byName(left.cookies).l_p?.value, "livePersistent", "\"clear expired\" keeps the others");
        await write(p.id, { set: [cookie("other", "1", { domain: "other.test" })] });
        const site = await write(p.id, { clear: ["127.0.0.1"] });
        assert.ok(site.removed >= 4, `clearing the site removes its cookies (${JSON.stringify(site)})`);
        assert.deepEqual(names(await list(p.id, true)), ["other"], "only the other site's cookie is left");
        const hist = await app.invoke("profiles_history", { id: p.id, limit: 50 });
        assert.ok(hist.some((h) => h.kind === "cookies_changed"), "changes are in the profile's history");
      }));
  });
}

describe("camouwolf: session cookies of a closed profile", { timeout: 240_000 }, () => {
  it("a closed Camouwolf lists only cookies its browser will still have at the next launch", () =>
    explained("wolf-session", async () => {
      const p = await app.createProfile({ name: "Wolf sessions", engine: "camouwolf" });
      await withProfile(app, p.id, async ({ page }) => {
        await page.goto(`${web.url}/set-cookies`);
        await page.waitForFunction(() => document.title === "set-done");
      });
      const listed = (await list(p.id)).cookies.filter((c) => c.expires === -1 && !c.queued).map((c) => c.name).sort();
      const listedCheck = (await app.invoke("cookies_check", { ids: [p.id], soonDays: 7 }))[0];
      let sent;
      await withProfile(app, p.id, async ({ page }) => {
        sent = await seenCookies(page, web, "wolf-session");
      });
      const dead = listed.filter((n) => sent.header[n] === undefined);
      assert.deepEqual(
        dead,
        [],
        `the closed profile listed session cookies [${listed}] (the sign-in check counted ${listedCheck.session} session cookies), ` +
          `but its browser threw [${dead}] away when it started again (Cookie: ${sent.rawHeader})`,
      );
    }));
});

describe("copying cookies between profiles, across engines (66)", { timeout: 480_000 }, () => {
  it("copies a closed Camoucat's cookies to a new Camouwolf, a used Camouwolf and another Camoucat, and their browsers send them", () =>
    explained("copy", async () => {
      const src = await app.createProfile({ name: "Copy source", engine: "camoucat" });
      await withProfile(app, src.id, async ({ page }) => {
        await page.goto(`${web.url}/set-cookies`);
        await page.waitForFunction(() => document.title === "set-done");
      });
      await write(src.id, { set: [cookie("o_p", "otherSite", { domain: "other.test" })] });
      const srcList = byName((await list(src.id, false)).cookies);
      assert.ok(srcList.srv_p && srcList.js_p && srcList.o_p, `source has its cookies: ${Object.keys(srcList)}`);

      const wNew = await app.createProfile({ name: "Copy to new wolf", engine: "camouwolf" });
      const wOld = await app.createProfile({ name: "Copy to used wolf", engine: "camouwolf" });
      const c2 = await app.createProfile({ name: "Copy to cat", engine: "camoucat" });
      // Two targets have run once, so they have a cookie file; wOld has cookies of its own.
      for (const t of [wOld, c2]) await withProfile(app, t.id, async ({ page }) => page.goto(`${web.url}/hello`));
      await write(wOld.id, { set: [cookie("keep_me", "1"), cookie("other_keep", "2", { domain: "other.test" })] });

      const all = await app.invoke("cookies_copy", { input: { from: src.id, to: [wNew.id, c2.id, src.id], domains: [], cookies: [], replace: false } });
      assert.equal(all.count, Object.keys(srcList).length, `every live cookie of the source is copied (${JSON.stringify(all)})`);
      assert.deepEqual(all.results.map((x) => x.id).sort(), [wNew.id, c2.id].sort(), "the source itself is skipped");
      assert.ok(all.results.every((x) => x.ok && x.failed === 0), JSON.stringify(all.results));

      const picked = await app.invoke("cookies_copy", {
        input: { from: src.id, to: [wOld.id], domains: [], cookies: [{ name: "js_p", domain: srcList.js_p.domain, path: "/" }], replace: true },
      });
      assert.equal(picked.count, 1, "only the chosen cookie");
      const wOldList = byName((await list(wOld.id)).cookies);
      assert.equal(wOldList.keep_me, undefined, "replace clears the target's cookies of that site first");
      assert.equal(wOldList.other_keep?.value, "2", "other sites of the target are left alone");
      assert.equal(wOldList.js_p?.value, "fromScript");

      for (const [t, want] of [
        [wNew, { srv_p: "fromServer", js_p: "fromScript" }],
        [c2, { srv_p: "fromServer", js_p: "fromScript" }],
        [wOld, { js_p: "fromScript" }],
      ]) {
        await withProfile(app, t.id, async ({ page }) => {
          const seen = await seenCookies(page, web, `copy-${t.engine}`);
          for (const [k, v] of Object.entries(want)) assert.equal(seen.header[k], v, `${t.name} (${t.engine}) sends the copied ${k} (Cookie: ${seen.rawHeader})`);
          if (want.srv_p) assert.equal(seen.doc.srv_p, undefined, `${t.name}: the copied HttpOnly cookie stays HttpOnly`);
          if (t === wOld) assert.equal(seen.header.keep_me, undefined, "the replaced cookie is gone");
        });
      }
      const wNewList = byName((await list(wNew.id)).cookies);
      assert.equal(wNewList.o_p?.domain, "other.test", "cookies of other sites are copied too");
    }));
});

describe("SameSite and Secure of a running Camoucat's cookies on a plain http site", { timeout: 360_000 }, () => {
  // Browsers send Secure cookies to 127.0.0.1 over http (a "potentially
  // trustworthy" origin), so this uses another address of this machine.
  let src;
  let session;
  let live;

  before(async () => {
    if (!plain) return;
    src = await app.createProfile({ name: "Http source", engine: "camoucat" });
    session = await app.launch(src.id);
    await session.page.goto(`${plain.url}/set-cookies`);
    await session.page.waitForFunction(() => document.title === "set-done");
    const seen = await seenCookies(session.page, plain, "src");
    assert.deepEqual(seen.header, { h_srv: "fromServer", h_js: "fromScript" }, "the http site's cookies work before the app touches them");
    live = byName((await list(src.id)).cookies);
  });

  after(async () => {
    await session?.browser.close().catch(() => {});
    if (src) await app.stopProfile(src.id).catch(() => {});
  });

  it("editing only a cookie's value in a running Camoucat keeps it working on the http site", { skip: NO_PLAIN }, () =>
    explained("http-edit", async () => {
      assert.equal(live.h_js.secure, false, "the site did not make it Secure");
      // What the cookie editor sends: the listed cookie with a new value.
      await write(src.id, { set: [{ ...live.h_js, value: "editedLive" }], remove: [] });
      const after = byName((await list(src.id)).cookies).h_js;
      const seen = await seenCookies(session.page, plain, "edited");
      assert.equal(
        seen.header.h_js,
        "editedLive",
        `after an edit of its value the cookie must still reach http://${plain.host} (now listed as secure=${after?.secure}, sameSite=${after?.sameSite}; the page got Cookie: ${seen.rawHeader})`,
      );
    }));

  it("cookies copied from a running Camoucat reach the http site in the target profiles", { skip: NO_PLAIN }, () =>
    explained("http-copy", async () => {
      const wolf = await app.createProfile({ name: "Http copy wolf", engine: "camouwolf" });
      const cat = await app.createProfile({ name: "Http copy cat", engine: "camoucat" });
      const r = await app.invoke("cookies_copy", { input: { from: src.id, to: [wolf.id, cat.id], domains: [plain.host], cookies: [], replace: false } });
      assert.ok(r.results.every((x) => x.ok), JSON.stringify(r));
      const problems = [];
      for (const t of [wolf, cat]) {
        const copied = byName((await list(t.id)).cookies).h_srv;
        await withProfile(app, t.id, async ({ page }) => {
          const seen = await seenCookies(page, plain, `copy-${t.engine}`);
          if (seen.header.h_srv !== "fromServer") problems.push(`${t.engine}: h_srv not sent (copied as secure=${copied?.secure}, sameSite=${copied?.sameSite}; Cookie: ${seen.rawHeader})`);
        });
      }
      assert.deepEqual(problems, [], "copied http cookies must keep working");
    }));

  it("exporting a running Camoucat's cookies keeps their Secure flag and SameSite as the site set them", { skip: NO_PLAIN }, () =>
    explained("http-export", async () => {
      const file = path.join(app.work, "export-running-cat.json");
      const n = await app.invoke("cookies_export_file", { id: src.id, cookies: null, format: "json", path: file });
      assert.ok(n >= 1);
      const h = JSON.parse(fs.readFileSync(file, "utf8")).find((c) => c.name === "h_srv");
      assert.equal(h.secure, false, `h_srv was set without Secure on http://${plain.host}, the export says ${JSON.stringify(h)}`);
    }));

  it("control: copied from the same Camoucat once it is closed, the http cookie keeps working", { skip: NO_PLAIN }, () =>
    explained("http-copy-closed", async () => {
      const liveView = live.h_srv;
      await session.browser.close().catch(() => {});
      await app.stopProfile(src.id);
      session = null;
      const disk = byName((await list(src.id)).cookies).h_srv;
      log(`h_srv: the running Camoucat listed sameSite=${liveView.sameSite} secure=${liveView.secure}; its closed file says sameSite=${disk.sameSite} secure=${disk.secure}`);
      assert.deepEqual({ secure: disk.secure, sameSite: disk.sameSite }, { secure: false, sameSite: "Lax" }, "read from the closed profile's own file");
      const wolf = await app.createProfile({ name: "Http copy from closed", engine: "camouwolf" });
      const r = await app.invoke("cookies_copy", { input: { from: src.id, to: [wolf.id], domains: [plain.host], cookies: [], replace: false } });
      assert.ok(r.results.every((x) => x.ok), JSON.stringify(r));
      await withProfile(app, wolf.id, async ({ page }) => {
        const seen = await seenCookies(page, plain, "copy-closed");
        assert.equal(seen.header.h_srv, "fromServer", `copied from the closed profile, h_srv reaches http://${plain.host} (Cookie: ${seen.rawHeader})`);
      });
    }));
});

describe("import and export (65)", { timeout: 420_000 }, () => {
  const parse = (text) => app.engine("transfer.parseCookies", { text });
  const T = 1830000000;

  it("reads every cookie format the import dialog accepts", () =>
    explained("parse", async () => {
      const cookieEditor = [
        { domain: ".example.com", expirationDate: T + 0.5, hostOnly: false, httpOnly: true, name: "ce_sid", path: "/", sameSite: "no_restriction", secure: true, session: false, storeId: "0", value: "abc" },
        { domain: "www.example.com", hostOnly: true, httpOnly: false, name: "ce_pref", path: "/", sameSite: "unspecified", secure: false, session: true, storeId: "0", value: "x=1" },
        { domain: "example.com", expirationDate: 1600000000, hostOnly: false, httpOnly: false, name: "ce_old", path: "/", sameSite: "lax", secure: false, session: false, value: "gone" },
      ];
      const r1 = byName(await parse(JSON.stringify(cookieEditor)));
      assert.deepEqual(r1.ce_sid, { name: "ce_sid", value: "abc", domain: ".example.com", path: "/", expires: T, httpOnly: true, secure: true, sameSite: "None" });
      assert.deepEqual(r1.ce_pref, { name: "ce_pref", value: "x=1", domain: "www.example.com", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" });
      assert.equal(r1.ce_old, undefined, "expired cookies are left out");

      // EditThisCookie: hostOnly false without the leading dot.
      const etc = [{ domain: "example.org", expirationDate: T, hostOnly: false, httpOnly: false, name: "etc", path: "/", sameSite: "strict", secure: false, session: false, storeId: "0", value: "1", id: 1 }];
      assert.deepEqual((await parse(JSON.stringify(etc)))[0], { name: "etc", value: "1", domain: ".example.org", path: "/", expires: T, httpOnly: false, secure: false, sameSite: "Strict" });

      // Playwright storageState.
      const pw = { cookies: [{ name: "pw", value: "1", domain: "example.net", path: "/p", expires: T, httpOnly: false, secure: true, sameSite: "Strict" }, { name: "pw_s", value: "2", domain: ".example.net", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }], origins: [] };
      const r3 = byName(await parse(JSON.stringify(pw)));
      assert.deepEqual(r3.pw, { name: "pw", value: "1", domain: "example.net", path: "/p", expires: T, httpOnly: false, secure: true, sameSite: "Strict" });
      assert.equal(r3.pw_s.expires, -1);

      // Puppeteer page.cookies(), Selenium get_cookies(), milliseconds.
      const misc = [
        { name: "pp", value: "2", domain: ".example.io", path: "/", expires: T + 0.123, size: 3, httpOnly: false, secure: false, session: false, sameSite: "Lax", priority: "Medium" },
        { name: "se", value: "3", domain: "example.dev", path: "/", expiry: T, httpOnly: false, secure: false },
        { name: "ms", value: "4", domain: "example.app", path: "/", expirationDate: T * 1000 },
      ];
      const r4 = byName(await parse(JSON.stringify(misc)));
      assert.deepEqual([r4.pp?.expires, r4.se?.expires, r4.ms?.expires], [T, T, T], "seconds, Selenium's expiry and milliseconds");

      // Netscape cookies.txt with CRLF, #HttpOnly_ and a tab inside a value.
      const txt = ["# Netscape HTTP Cookie File", "# a comment", "", `.example.com\tTRUE\t/\tTRUE\t${T}\tns_sid\tv1`, `#HttpOnly_www.example.com\tFALSE\t/app\tFALSE\t0\tns_sess\tv\t2`].join("\r\n");
      const r5 = byName(await parse(txt));
      assert.deepEqual(r5.ns_sid, { name: "ns_sid", value: "v1", domain: ".example.com", path: "/", expires: T, httpOnly: false, secure: true, sameSite: "Lax" });
      assert.deepEqual(r5.ns_sess, { name: "ns_sess", value: "v\t2", domain: "www.example.com", path: "/app", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" });

      await assert.rejects(parse("this is not a cookie file"), /no cookies found/, "plain text is refused with a reason");
      await assert.rejects(parse("[{ broken json"), /not valid JSON/);
    }));

  it("imports into two profiles at once (replacing the site's old cookies) and the browsers send them", () =>
    explained("import", async () => {
      const cat = await app.createProfile({ name: "Import cat", engine: "camoucat" });
      const wolf = await app.createProfile({ name: "Import wolf", engine: "camouwolf" });
      await withProfile(app, cat.id, async ({ page }) => page.goto(`${web.url}/hello`));
      await write(cat.id, { set: [cookie("stale", "old")] });
      const file = [
        "# Netscape HTTP Cookie File",
        `127.0.0.1\tFALSE\t/\tFALSE\t${nowS() + 10 * DAY}\tim_ns\tfromTxt`,
        `#HttpOnly_127.0.0.1\tFALSE\t/\tFALSE\t${nowS() + 10 * DAY}\tim_ho\thidden`,
      ].join("\n");
      const parsed = await parse(file);
      const json = JSON.stringify([{ domain: "127.0.0.1", expirationDate: nowS() + 10 * DAY, hostOnly: true, httpOnly: false, name: "im_json", path: "/", sameSite: "lax", secure: false, value: "fromJson" }]);
      const set = [...parsed, ...(await parse(json))];
      // As the import dialog does for each chosen profile, with "replace the sites' cookies".
      for (const p of [cat, wolf]) {
        const r = await write(p.id, { set, clear: ["127.0.0.1"] });
        assert.equal(r.failed, 0, JSON.stringify(r));
      }
      assert.equal(byName((await list(cat.id)).cookies).stale, undefined, "replace removed the old cookie of that site");
      for (const p of [cat, wolf]) {
        await withProfile(app, p.id, async ({ page }) => {
          const seen = await seenCookies(page, web, `import-${p.engine}`);
          assert.deepEqual({ a: seen.header.im_ns, b: seen.header.im_ho, c: seen.header.im_json, d: seen.header.stale }, { a: "fromTxt", b: "hidden", c: "fromJson", d: undefined }, `${p.engine} (Cookie: ${seen.rawHeader})`);
          assert.equal(seen.doc.im_ho, undefined, "#HttpOnly_ lines import as HttpOnly");
        });
      }
    }));

  it("exports Cookie-Editor JSON and cookies.txt that read back to the same cookies, one file per profile in bulk", () =>
    explained("export", async () => {
      const p = await app.createProfile({ name: "Export: a/b", engine: "camoucat" });
      const q = await app.createProfile({ name: "Export two", engine: "camouwolf" });
      await withProfile(app, p.id, async ({ page }) => {
        await page.goto(`${web.url}/set-cookies`);
        await page.waitForFunction(() => document.title === "set-done");
      });
      await write(p.id, { set: [cookie("ex_dom", "d", { domain: ".example.com", secure: true, sameSite: "Strict" }), cookie("ex_ho", "h", { httpOnly: true, path: "/sub" })] });
      await write(q.id, { set: [cookie("q1", "1"), cookie("q2", "2", { expires: -1 })] });
      const have = (await list(p.id, false)).cookies;
      const key = (c) => `${c.domain}|${c.path}|${c.name}`;
      const strip = (c, sameSite = true) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, ...(sameSite ? { sameSite: c.sameSite } : {}) });
      const sorted = (l, ss) => l.map((c) => strip(c, ss)).sort((a, b) => key(a).localeCompare(key(b)));

      const dir = path.join(app.work, "exports");
      fs.mkdirSync(dir);
      const jsonFile = path.join(dir, "one.json");
      const txtFile = path.join(dir, "one.txt");
      assert.equal(await app.invoke("cookies_export_file", { id: p.id, cookies: null, format: "json", path: jsonFile }), have.length);
      assert.equal(await app.invoke("cookies_export_file", { id: p.id, cookies: null, format: "netscape", path: txtFile }), have.length);
      const jsonText = fs.readFileSync(jsonFile, "utf8");
      const asJson = JSON.parse(jsonText);
      assert.ok(asJson.every((c) => "hostOnly" in c && "expirationDate" in c === !c.session), "Cookie-Editor fields");
      assert.equal((fs.statSync(jsonFile).mode & 0o777).toString(8), "600", "the export is private to the user");
      assert.deepEqual(sorted(await parse(jsonText), true), sorted(have, true), "JSON reads back the same, SameSite included");
      const txt = fs.readFileSync(txtFile, "utf8");
      assert.match(txt, /^# Netscape HTTP Cookie File/);
      assert.match(txt, /^#HttpOnly_127\.0\.0\.1\tFALSE\t\/sub\t/m, "HttpOnly marked the cookies.txt way");
      assert.deepEqual(sorted(await parse(txt), false), sorted(have, false), "cookies.txt reads back the same (it has no SameSite)");
      // The clipboard export is the same text.
      assert.equal((await app.engine("cookies.format", { cookies: have, format: "json" })).text, jsonText);

      const bulk = path.join(dir, "bulk");
      fs.mkdirSync(bulk);
      const many = await app.invoke("cookies_export_many", { ids: [p.id, q.id], format: "json", dir: bulk });
      assert.deepEqual(many.failed, []);
      assert.deepEqual(fs.readdirSync(bulk).sort(), ["Export two.json", "Export_ a_b.json"], "one file per profile, named after it");
      const qFile = JSON.parse(fs.readFileSync(path.join(bulk, "Export two.json"), "utf8"));
      assert.deepEqual(qFile.map((c) => c.name).sort(), ["q1", "q2"], "a closed profile's queued cookies are exported too");
      const again = await app.invoke("cookies_export_many", { ids: [q.id], format: "netscape", dir: bulk });
      assert.equal(again.written[0].count, 2);
      assert.ok(fs.existsSync(path.join(bulk, "Export two.txt")));
    }));
});

describe("the sign-in check (67)", { timeout: 300_000 }, () => {
  it("counts expired, soon-ending and session cookies and recognises signed-in and expired sign-ins", () =>
    explained("check", async () => {
      const p = await app.createProfile({ name: "Signed in", engine: "camouwolf" });
      const empty = await app.createProfile({ name: "Signed out", engine: "camoucat" });
      // A cookie file first: a profile never opened queues its cookies, and the queue drops expired ones.
      await withProfile(app, p.id, async ({ page }) => page.goto(`${web.url}/hello`));
      const t = nowS();
      await write(p.id, {
        set: [
          cookie("user_session", "gh", { domain: ".github.com", secure: true, expires: t + 60 * DAY }),
          cookie("c_user", "1", { domain: ".facebook.com", secure: true, expires: t + 60 * DAY }),
          cookie("xs", "2", { domain: ".facebook.com", secure: true, expires: t - DAY }),
          cookie("SID", "g", { domain: ".google.com", secure: true, expires: t + 3 * DAY }),
          cookie("li_at", "l", { domain: ".linkedin.com", secure: true, expires: -1 }),
          cookie("misc", "m", { domain: "example.org", expires: t + 2 * DAY }),
        ],
      });
      const [row] = await app.invoke("cookies_check", { ids: [p.id], soonDays: 7 });
      assert.equal(row.id, p.id);
      assert.equal(row.error, undefined, JSON.stringify(row));
      assert.deepEqual(
        { total: row.total, expired: row.expired, soon: row.soon, session: row.session, domains: row.domains },
        { total: 6, expired: 1, soon: 2, session: 1, domains: 5 },
        JSON.stringify(row),
      );
      const sites = Object.fromEntries(row.sites.map((s) => [s.id, s]));
      assert.equal(sites.github?.state, "in", "GitHub signed in");
      assert.equal(sites.facebook?.state, "expired", "Facebook's xs expired: the sign-in has ended");
      assert.equal(sites.google?.state, "in");
      assert.equal(sites.google.expires, t + 3 * DAY, "the sign-in ends with its cookie");
      assert.equal(sites.linkedin?.state, "in");
      assert.equal(sites.linkedin.expires, -1, "a session sign-in");
      assert.equal(sites.x, undefined, "not signed in to X");

      const allRows = await app.invoke("cookies_check", { ids: [], soonDays: 7 });
      const other = allRows.find((r) => r.id === empty.id);
      assert.ok(other && other.total === 0 && other.sites.length === 0, `an empty profile is checked too and shows no sign-in: ${JSON.stringify(other)}`);
      const sitesList = await app.engine("cookies.sites");
      assert.ok(["google", "facebook", "instagram", "tiktok", "x", "linkedin", "amazon", "github", "reddit", "microsoft", "shopee"].every((id) => sitesList.some((s) => s.id === id)), "the sites PLAN 67 names");
    }));
});

describe("the API's cookie routes", { timeout: 300_000 }, () => {
  it("lists and sets cookies of closed and open profiles in every body shape", () =>
    explained("api", async () => {
      const p = await app.createProfile({ name: "API cookies", engine: "camoucat" });
      await withProfile(app, p.id, async ({ page }) => page.goto(`${web.url}/hello`));
      const base = `/api/v1/profiles/${p.id}/cookies`;
      await app.api("POST", base, [cookie("a1", "array")]);
      await app.api("POST", base, { cookies: [cookie("a2", "wrapped"), cookie("gone", "old", { expires: nowS() - DAY })] });
      await app.api("POST", base, { text: `127.0.0.1\tFALSE\t/\tFALSE\t${nowS() + DAY}\ta3\tnetscape` });
      await app.api("POST", base, { set: [cookie("a4", "window")], remove: [{ name: "a1", domain: "127.0.0.1", path: "/" }] });
      const got = await app.api("GET", base);
      assert.equal(got.live, false);
      assert.deepEqual(names(got).filter((n) => n.startsWith("a")), ["a2", "a3", "a4"], JSON.stringify(got));
      assert.ok(!names(got).includes("gone"), "expired ones only with ?expired=true");
      assert.ok(names(await app.api("GET", `${base}?expired=true`)).includes("gone"));

      const replaced = await app.api("POST", base, { text: JSON.stringify([{ domain: "127.0.0.1", name: "only", value: "1", expirationDate: nowS() + DAY }]), replace: true });
      assert.equal(replaced.set, 1);
      assert.deepEqual(names(await app.api("GET", `${base}?expired=true`)), ["only"], "replace: the profile keeps only the new cookies");
      await assert.rejects(app.api("GET", `/api/v1/profiles/00000000-0000-0000-0000-000000000000/cookies`), /: 404 /, "an unknown profile is a 404");

      await withProfile(app, p.id, async ({ page }) => {
        const r = await app.api("POST", base, [cookie("api_live", "now")]);
        assert.equal(r.live, true);
        const seen = await seenCookies(page, web, "api");
        assert.equal(seen.header.api_live, "now", "a cookie set through the API on an open profile reaches the site at once");
        assert.equal((await app.api("GET", base)).live, true);
      });

      // The client's mistakes: a 4xx answer with the reason, not a server error.
      const answer = async (body) => app.api("POST", base, body).then(() => "accepted", (e) => String(e.message).replace(/^POST \S+: /, ""));
      const answers = { "unreadable text": await answer({ text: "nothing to see" }), "malformed cookie": await answer([cookie("bad;name", "x")]) };
      const wrong = Object.entries(answers).filter(([, a]) => !/^4\d\d /.test(a)).map(([what, a]) => `${what} -> ${a}`);
      assert.deepEqual(wrong, [], "a client's malformed cookies get a 4xx answer with the reason, not a server error");
    }));
});
