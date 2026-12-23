// PLAN group I (74): the local REST API, end to end on a sandboxed app with
// real Camoucat and Camouwolf browsers. Every route listed by GET /api/v1 is
// called at least once with a real effect; auth, the Host/Origin guard, the
// error format and the discovery file are checked too.
//
// The proxy check asks its lookups through a local test proxy: ip-api.com is a
// fake, the HTTPS side (www.google.com, api.ipify.org...) a local server with a
// certificate of a test CA the app trusts, the UDP check a local STUN server.
// Nothing leaves the machine.
//
// Run: see docs/TESTING.md (functional tests); this file starts its own app.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { freePort, playwright, processesUnder, webServer, workRoot } from "./harness.mjs";
import * as A from "./automation-helpers.mjs";
import { EGRESS, FAKE_INTERNET_HOSTS, deadPort, makeCerts, routeTo, startFakeInternet, startFakeIpApi, startProxy, startStun } from "./proxy-servers.mjs";

const T = { timeout: 600_000 };

describe("local REST API (PLAN 74)", { timeout: 3_600_000 }, () => {
  let app;
  let web;
  let routes;
  let tracker;
  let cat; // a Camoucat profile made through the API
  let wolf; // a Camouwolf profile made through the API
  let shop; // a group
  const checkNet = {}; // the local internet of the proxy check (see the top)

  /** A request that never throws; successes count for the route coverage. */
  async function call(method, route, opts) {
    const r = await A.raw(app, method, route, opts);
    tracker?.note(method, route, r.status);
    return r;
  }
  const ok = (r, what) => assert.ok(r.status >= 200 && r.status < 300, `${what}: HTTP ${r.status} ${r.text.slice(0, 400)}`);
  const errorOf = (r) => r.json?.error ?? {};
  /** Wait until a profile is fully closed: a run reports "done" a moment before (see the recipes tests). */
  const settle = (id) =>
    A.waitUntil(async () => {
      const v = (await A.raw(app, "GET", `/api/v1/profiles/${id}`)).json;
      return v && !v.running && !v.busy;
    }, `profile ${id} to be fully closed`, 90_000);

  before(async () => {
    web = await webServer(A.formRoutes());
    checkNet.dir = fs.mkdtempSync(path.join(workRoot, "automation-api-certs-"));
    checkNet.certs = makeCerts(checkNet.dir, { names: FAKE_INTERNET_HOSTS });
    checkNet.ipApi = await startFakeIpApi();
    checkNet.internet = await startFakeInternet({ certs: checkNet.certs });
    checkNet.stun = await startStun();
    checkNet.socks = await startProxy({ name: "socks5", kinds: ["socks5"], udp: true, route: routeTo({ web, ipApi: checkNet.ipApi, lookups: checkNet.internet, internet: false }) });
    app = await A.startAutomationApp({
      name: "automation-api",
      settings: { language: "en", proxyCheckStun: `127.0.0.1:${checkNet.stun.port}` },
      env: { NODE_EXTRA_CA_CERTS: checkNet.certs.caFile },
    });
    routes = (await A.raw(app, "GET", "/api/v1")).json.routes;
    tracker = A.routeTracker(routes);
  }, { timeout: 1_200_000 }); // waits for a free app slot too

  after(async () => {
    await app?.stop();
    await A.closeServers(web, checkNet.ipApi, checkNet.internet, checkNet.stun, checkNet.socks);
    if (checkNet.dir) fs.rmSync(checkNet.dir, { recursive: true, force: true });
  });

  test("the discovery file api.json names the address and token, readable by the owner only", T, async () => {
    const file = `${app.data}/api.json`;
    assert.ok(fs.existsSync(file), "api.json is written next to the data while the API is on");
    const d = A.readJson(file);
    assert.equal(d.url, `http://127.0.0.1:${app.apiPort}`, "api.json url");
    assert.equal(d.port, app.apiPort, "api.json port");
    assert.equal(d.token, app.apiToken, "api.json token");
    assert.ok(typeof d.version === "string" && d.version.length > 0, "api.json version");
    assert.equal(fs.readlinkSync(`/proc/${d.pid}/exe`), app.exe, "api.json pid is the running app");
    assert.equal(A.mode(file), 0o600, `api.json must be 0600, is ${A.mode(file).toString(8)}`);
  });

  test("status and the route index answer", T, async () => {
    const idx = await call("GET", "/api/v1");
    ok(idx, "GET /api/v1");
    assert.equal(idx.json.version, 1);
    assert.ok(routes.length >= 38, `the index lists every route (${routes.length})`);
    const st = await call("GET", "/api/v1/status");
    ok(st, "GET /api/v1/status");
    assert.equal(st.json.app.name, "Camou Manager");
    assert.equal(st.json.api.port, app.apiPort);
    assert.equal(typeof st.json.running, "number");
    assert.equal(typeof st.json.profiles, "number");
  });

  test("requests without the right token are refused with a JSON 401; the accepted token forms work", T, async () => {
    const refused = {
      "no token": await A.raw(app, "GET", "/api/v1/status", { token: null }),
      "wrong token": await A.raw(app, "GET", "/api/v1/status", { token: "0".repeat(32) }),
      "token minus its last character": await A.raw(app, "GET", "/api/v1/status", { token: app.apiToken.slice(0, -1) }),
      "token plus a character": await A.raw(app, "GET", "/api/v1/status", { token: `${app.apiToken}x` }),
      "unknown route without a token": await A.raw(app, "GET", "/api/v1/nothing-here", { token: null }),
      "wrong token as ?token=": await A.raw(app, "GET", "/api/v1/status?token=nope", { token: null }),
    };
    for (const [what, r] of Object.entries(refused)) {
      assert.equal(r.status, 401, `${what}: expected 401, got ${r.status} ${r.text}`);
      assert.equal(errorOf(r).code, "unauthorized", `${what}: JSON error code`);
      assert.ok(errorOf(r).message, `${what}: JSON error message`);
    }
    const accepted = {
      "Authorization: Bearer": await A.raw(app, "GET", "/api/v1/status"),
      "authorization: bearer (lower case)": await A.raw(app, "GET", "/api/v1/status", { token: null, headers: { authorization: `bearer ${app.apiToken}` } }),
      "X-Api-Key": await A.raw(app, "GET", "/api/v1/status", { token: null, headers: { "X-Api-Key": app.apiToken } }),
      "?token=": await A.raw(app, "GET", `/api/v1/status?token=${app.apiToken}`, { token: null }),
    };
    for (const [what, r] of Object.entries(accepted)) assert.equal(r.status, 200, `${what}: expected 200, got ${r.status} ${r.text}`);
  });

  test("web pages (an Origin header) and foreign Host names are refused", T, async () => {
    const origin = await A.raw(app, "GET", "/api/v1/status", { headers: { Origin: "http://evil.example" } });
    assert.equal(origin.status, 403, `Origin: ${origin.status} ${origin.text}`);
    assert.equal(errorOf(origin).code, "forbidden");
    const auth = `Authorization: Bearer ${app.apiToken}`;
    const evil = await A.rawHttp(app.apiPort, `GET /api/v1/status HTTP/1.1\r\nHost: evil.example\r\n${auth}`);
    assert.equal(evil.status, 403, `Host evil.example (DNS rebinding): ${evil.status} ${evil.body}`);
    const rebind = await A.rawHttp(app.apiPort, `GET /api/v1/status HTTP/1.1\r\nHost: 127.0.0.1.nip.io:${app.apiPort}\r\n${auth}`);
    assert.equal(rebind.status, 403, `Host 127.0.0.1.nip.io: ${rebind.status}`);
    const local = await A.rawHttp(app.apiPort, `GET /api/v1/status HTTP/1.1\r\nHost: localhost:${app.apiPort}\r\n${auth}`);
    assert.equal(local.status, 200, `Host localhost:port: ${local.status} ${local.body}`);
    const noHost = await A.rawHttp(app.apiPort, `GET /api/v1/status HTTP/1.0\r\n${auth}`);
    assert.equal(noHost.status, 403, `no Host header: ${noHost.status}`);
  });

  test("errors are JSON with a code and a message", T, async () => {
    const cases = [
      ["unknown route", await A.raw(app, "GET", "/api/v1/nothing-here"), 404, "not_found"],
      ["body that is not JSON", await A.raw(app, "POST", "/api/v1/groups", { rawBody: "{nope" }), 400, "bad_request"],
      ["missing profile", await A.raw(app, "GET", "/api/v1/profiles/doesnotexist"), 404, "not_found"],
      ["missing recipe", await A.raw(app, "GET", "/api/v1/recipes/doesnotexist"), 404, "not_found"],
      ["missing run", await A.raw(app, "GET", "/api/v1/runs/doesnotexist"), 404, "not_found"],
      ["missing task", await A.raw(app, "POST", "/api/v1/tasks/doesnotexist/run"), 404, "not_found"],
    ];
    for (const [what, r, status, code] of cases) {
      assert.equal(r.status, status, `${what}: ${r.status} ${r.text}`);
      assert.match(r.headers.get("content-type") ?? "", /application\/json/, `${what}: content type`);
      assert.equal(errorOf(r).code, code, `${what}: code in ${r.text}`);
      assert.ok(errorOf(r).message?.length > 3, `${what}: message in ${r.text}`);
    }
  });

  test("a wrong HTTP method gets a JSON error like every other error", T, async () => {
    const r = await A.raw(app, "PUT", "/api/v1/profiles", { body: {} });
    assert.equal(r.status, 405, `PUT /api/v1/profiles: ${r.status}`);
    assert.ok(
      r.json?.error?.code,
      `BUG: 405 Method Not Allowed comes with an empty, non-JSON body (content-type "${r.headers.get("content-type")}", body ${JSON.stringify(r.text)}); ` +
        "every other error is {error:{code,message}} (routes.rs router() has no method-not-allowed fallback)",
    );
  });

  test("groups, proxies and extensions", T, async () => {
    const g = await call("POST", "/api/v1/groups", { body: { name: "Shop", color: "#3b82f6" } });
    ok(g, "POST /groups");
    shop = g.json;
    assert.equal(shop.name, "Shop");
    const bad = await call("POST", "/api/v1/groups", { body: {} });
    assert.equal(bad.status, 400, `a group without a name: ${bad.status} ${bad.text}`);
    const gl = await call("GET", "/api/v1/groups");
    ok(gl, "GET /groups");
    assert.ok(gl.json.items.some((x) => x.id === shop.id), "the new group is listed");

    const p = await call("POST", "/api/v1/proxies", { body: { line: "http://user:pw@127.0.0.1:3128", name: "Local squid" } });
    ok(p, "POST /proxies");
    const pl = await call("GET", "/api/v1/proxies");
    ok(pl, "GET /proxies");
    const saved = pl.json.items.find((x) => x.name === "Local squid");
    assert.ok(saved, `the proxy is listed: ${pl.text}`);
    assert.equal(saved.host, "127.0.0.1");
    assert.equal(saved.port, 3128);
    const pbad = await call("POST", "/api/v1/proxies", { body: { line: "not a proxy" } });
    assert.equal(pbad.status, 400, `a bad proxy line: ${pbad.status} ${pbad.text}`);

    // The check: a live proxy (exit, place, latency, UDP) and a dead one; the results are data, not an HTTP error.
    const live = await call("POST", "/api/v1/proxies", { body: { line: `socks5://127.0.0.1:${checkNet.socks.port}`, name: "Local socks" } });
    ok(live, "POST /proxies (socks5)");
    const dead = await call("POST", "/api/v1/proxies", { body: { line: `http://127.0.0.1:${await deadPort()}`, name: "Dead http" } });
    ok(dead, "POST /proxies (dead)");
    const chk = await call("POST", "/api/v1/proxies/check", { body: { ids: [live.json.id, dead.json.id] } });
    ok(chk, "POST /proxies/check");
    assert.equal(chk.json.total, 2, `two proxies checked: ${chk.text}`);
    assert.equal(chk.json.alive, 1, `one alive: ${chk.text}`);
    const [cl, cd] = [live.json.id, dead.json.id].map((id) => chk.json.items.find((x) => x.id === id));
    assert.ok(cl && cd, `each checked proxy is in items: ${chk.text}`);
    assert.equal(cl.check.ok, true, `the local socks5 is alive: ${JSON.stringify(cl.check)}`);
    assert.equal(cl.check.ip, "81.2.69.142", "the exit IP comes from the (fake) ip-api through the proxy");
    assert.equal(cl.check.countryCode, "GB");
    assert.equal(typeof cl.check.latencyMs, "number");
    assert.equal(cl.check.udp, true, `the socks5 carries UDP: ${cl.check.udpError}`);
    assert.equal(cl.check.udpIp, EGRESS, "the STUN server saw the proxy's UDP exit");
    assert.equal(cd.check.ok, false, "the dead proxy is not alive");
    assert.ok(cd.check.error, "the dead proxy's check says why");
    assert.ok(checkNet.stun.seen.length > 0, "the UDP check asked the local STUN server");
    const kept = (await call("GET", "/api/v1/proxies")).json.items.find((x) => x.id === live.json.id);
    assert.equal(kept?.check?.ok, true, "the result is kept on the proxy");
    const cbad = await call("POST", "/api/v1/proxies/check", { body: { ids: "all" } });
    assert.equal(cbad.status, 400, `ids that are not a list: ${cbad.status} ${cbad.text}`);

    const ext = await call("GET", "/api/v1/extensions");
    ok(ext, "GET /extensions");
    assert.ok(Array.isArray(ext.json.items), "extensions are a list");
  });

  test("profiles: create (proxy, group, tags, several with a name pattern), read, filter, patch", T, async () => {
    const c = await call("POST", "/api/v1/profiles", {
      body: { name: "API Cat", engine: "camoucat", group: "Shop", tags: ["api", "t1"], notes: "made by the API test" },
    });
    ok(c, "POST /profiles (Camoucat)");
    cat = c.json.items[0];
    assert.equal(cat.name, "API Cat");
    assert.equal(cat.engine, "camoucat");
    assert.equal(cat.groupId, shop.id, "the group by name");
    assert.deepEqual(cat.tags, ["api", "t1"]);

    const w = await call("POST", "/api/v1/profiles", { body: { name: "API Wolf", engine: "camouwolf", proxy: "socks5://u:p@10.9.8.7:1080" } });
    ok(w, "POST /profiles (Camouwolf with a proxy line)");
    wolf = w.json.items[0];
    assert.equal(wolf.engine, "camouwolf");
    assert.equal(wolf.proxy.kind, "socks5", `proxy parsed: ${JSON.stringify(wolf.proxy)}`);
    assert.equal(wolf.proxy.host, "10.9.8.7");
    assert.equal(wolf.proxy.port, 1080);
    assert.equal(wolf.proxy.username, "u");
    // The proxy is not reachable: remove it so the profile can open in later tests.
    const np = await call("PATCH", `/api/v1/profiles/${wolf.id}`, { body: { proxy: "none" } });
    ok(np, "PATCH proxy none");
    assert.equal(np.json.proxy.kind, "none");

    const many = await call("POST", "/api/v1/profiles", { body: { count: 2, namePattern: "Batch {n}", engine: "camoucat", tags: ["batch"] } });
    ok(many, "POST /profiles count 2");
    assert.deepEqual(many.json.items.map((x) => x.name).sort(), ["Batch 1", "Batch 2"]);

    const one = await call("GET", `/api/v1/profiles/${cat.id}`);
    ok(one, "GET /profiles/{id}");
    assert.equal(one.json.notes, "made by the API test");

    const byGroup = await call("GET", "/api/v1/profiles?group=Shop");
    assert.deepEqual(byGroup.json.items.map((x) => x.name), ["API Cat"], "filter by group name");
    const byTag = await call("GET", "/api/v1/profiles?tag=batch");
    assert.equal(byTag.json.items.length, 2, "filter by tag");
    const byEngine = await call("GET", "/api/v1/profiles?engine=camouwolf");
    assert.deepEqual(byEngine.json.items.map((x) => x.name), ["API Wolf"], "filter by engine");
    const page = await call("GET", "/api/v1/profiles?limit=2&offset=1");
    assert.equal(page.json.items.length, 2, "limit");
    assert.equal(page.json.total, 4, "total ignores the page");
    const search = await call("GET", "/api/v1/profiles?search=batch%202");
    assert.deepEqual(search.json.items.map((x) => x.name), ["Batch 2"], "search");

    const patched = await call("PATCH", `/api/v1/profiles/${cat.id}`, { body: { notes: "patched", tags: ["api"], proxy: "127.0.0.1:3128:user:pw" } });
    ok(patched, "PATCH /profiles/{id}");
    assert.equal(patched.json.notes, "patched");
    assert.deepEqual(patched.json.tags, ["api"]);
    assert.equal(patched.json.proxy.kind, "http", `host:port:user:pass is read as http: ${JSON.stringify(patched.json.proxy)}`);
    assert.equal(patched.json.proxy.port, 3128);
    const back = await call("PATCH", `/api/v1/profiles/${cat.id}`, { body: { proxy: "none" } });
    assert.equal(back.json.proxy.kind, "none");

    const noGroup = await call("POST", "/api/v1/profiles", { body: { name: "X", group: "NoSuchGroup" } });
    assert.equal(noGroup.status, 404, `an unknown group: ${noGroup.status} ${noGroup.text}`);
    const noProxy = await call("POST", "/api/v1/profiles", { body: { name: "X", proxy: "not a proxy at all" } });
    assert.equal(noProxy.status, 400, `a bad proxy: ${noProxy.status} ${noProxy.text}`);
  });

  test("an unknown engine name is refused instead of making a profile of another engine", T, async () => {
    const r = await call("POST", "/api/v1/profiles", { body: { name: "Netscape?", engine: "netscape" } });
    if (r.status === 200) {
      const made = r.json.items[0];
      await A.raw(app, "DELETE", `/api/v1/profiles/${made.id}?permanent=true`);
      assert.fail(`BUG: engine "netscape" was accepted and silently made a ${made.engine} profile (profiles/model.rs sanitize() replaces an unknown engine with camouwolf; api/routes.rs create_profiles_value does not check it)`);
    }
    assert.equal(r.status, 400, `engine "netscape": ${r.status} ${r.text}`);
  });

  test("fingerprint: a new one for another OS while closed; refused while open", T, async () => {
    const b1 = (await call("GET", "/api/v1/profiles?search=batch%201")).json.items[0];
    const r = await call("POST", `/api/v1/profiles/${b1.id}/fingerprint`, { body: { os: "linux" } });
    ok(r, "POST /fingerprint");
    assert.equal(r.json.os, "linux");
    assert.match(r.json.fingerprint.userAgent, /Linux/, `the new user agent is a Linux one: ${r.json.fingerprint.userAgent}`);
  });

  test("Camoucat: start with a URL, connect Playwright, open a tab, list tabs, set and read cookies, stop", T, async () => {
    const s = await call("POST", `/api/v1/profiles/${cat.id}/start`, { body: { url: `${web.url}/form` } });
    ok(s, "POST /start");
    assert.equal(s.json.started, true);
    const pw = s.json.automation.playwright;
    assert.equal(pw.browserType, "firefox");
    assert.match(pw.wsEndpoint, /^ws:\/\/127\.0\.0\.1:\d+\//, "a local endpoint");
    const browser = await playwright.firefox.connect(pw.wsEndpoint, { timeout: 60_000 });
    try {
      const ctx = browser.contexts()[0];
      let form;
      await A.waitUntil(() => (form = ctx.pages().find((p) => p.url().endsWith("/form"))), "the start URL to open", 30_000);
      assert.equal(await form.title(), "Sign up");
      assert.equal(await form.evaluate(() => navigator.webdriver), false, "navigator.webdriver stays false under automation");

      const again = await call("POST", `/api/v1/profiles/${cat.id}/start`, { body: {} });
      ok(again, "POST /start again");
      assert.equal(again.json.started, false, "a second start does not open another browser");
      assert.equal(again.json.automation.playwright.wsEndpoint, pw.wsEndpoint, "the same endpoint");
      const au = await call("GET", `/api/v1/profiles/${cat.id}/automation`);
      ok(au, "GET /automation");
      assert.equal(au.json.playwright.wsEndpoint, pw.wsEndpoint);
      assert.equal(au.json.cdp, null, "Camoucat has no CDP endpoint");

      const o = await call("POST", `/api/v1/profiles/${cat.id}/open`, { body: { url: `${web.url}/items` } });
      ok(o, "POST /open");
      let tabs;
      await A.waitUntil(async () => (tabs = (await call("GET", `/api/v1/profiles/${cat.id}/tabs`)).json)?.some?.((t) => t.url.endsWith("/items")), "the new tab in GET /tabs", 30_000);
      assert.ok(tabs.some((t) => t.url.endsWith("/form") && t.title === "Sign up"), `both tabs are listed with titles: ${JSON.stringify(tabs)}`);
      const noUrl = await call("POST", `/api/v1/profiles/${cat.id}/open`, { body: {} });
      assert.equal(noUrl.status, 400, "open without a url");
      const js = await call("POST", `/api/v1/profiles/${cat.id}/open`, { body: { url: "javascript:alert(1)" } });
      assert.equal(js.status, 400, "open javascript:");

      const sc = await call("POST", `/api/v1/profiles/${cat.id}/cookies`, { body: { cookies: [{ name: "sid", value: "abc123", domain: "127.0.0.1", path: "/", expires: Math.floor(Date.now() / 1000) + 3600 }] } });
      ok(sc, "POST /cookies (running)");
      assert.equal(sc.json.set, 1);
      assert.equal(sc.json.live, true, "written into the open browser");
      const inBrowser = await ctx.cookies(web.url);
      assert.ok(inBrowser.some((c) => c.name === "sid" && c.value === "abc123"), `the browser has the cookie: ${JSON.stringify(inBrowser)}`);
      const gc = await call("GET", `/api/v1/profiles/${cat.id}/cookies`);
      ok(gc, "GET /cookies");
      assert.ok(gc.json.cookies.some((c) => c.name === "sid"), "GET /cookies lists it");

      const running = await call("GET", "/api/v1/running");
      ok(running, "GET /running");
      assert.ok(running.json.items.some((x) => x.id === cat.id), "listed as running");
      const fp = await call("POST", `/api/v1/profiles/${cat.id}/fingerprint`, { body: {} });
      assert.equal(fp.status, 409, `a new fingerprint while open: ${fp.status} ${fp.text}`);
      const del = await call("DELETE", `/api/v1/profiles/${cat.id}`);
      assert.equal(del.status, 409, `delete while open: ${del.status} ${del.text}`);
    } finally {
      await browser.close().catch(() => {});
    }
    const st = await call("POST", `/api/v1/profiles/${cat.id}/stop`);
    ok(st, "POST /stop");
    assert.equal(st.json.stopped, true);
    assert.equal((await app.profile(cat.id)).running, false, "closed when /stop answers");
    const au = await call("GET", `/api/v1/profiles/${cat.id}/automation`);
    assert.equal(au.status, 409, `automation of a closed profile: ${au.status}`);
    assert.equal(errorOf(au).code, "not_running");
    const tabs = await call("GET", `/api/v1/profiles/${cat.id}/tabs`);
    assert.equal(tabs.status, 409, "tabs of a closed profile");
    const kept = await call("GET", `/api/v1/profiles/${cat.id}/cookies`);
    assert.ok(kept.json.cookies.some((c) => c.name === "sid"), `the cookie stays in the closed profile: ${kept.text.slice(0, 300)}`);
  });

  test("Camoucat: a cookie that lasts longer than 400 days, written into the open browser, is really there", T, async () => {
    // Browsers cap cookie lifetimes at 400 days; cookies exported by older tools often last longer.
    const s = await call("POST", `/api/v1/profiles/${cat.id}/start`, { body: { headless: true } });
    ok(s, "POST /start");
    const now = Math.floor(Date.now() / 1000);
    try {
      const r = await call("POST", `/api/v1/profiles/${cat.id}/cookies`, {
        body: [
          { name: "short_life", value: "1", domain: "127.0.0.1", path: "/", expires: now + 399 * 86400 },
          { name: "long_life", value: "1", domain: "127.0.0.1", path: "/", expires: now + 5 * 365 * 86400 },
        ],
      });
      ok(r, "POST /cookies");
      assert.equal(r.json.live, true, "written into the open browser");
      const have = (await call("GET", `/api/v1/profiles/${cat.id}/cookies`)).json.cookies.map((c) => c.name);
      assert.ok(have.includes("short_life"), `a 399-day cookie is kept: ${have}`);
      assert.ok(
        have.includes("long_life") || r.json.failed > 0,
        `BUG: POST /cookies answered ${JSON.stringify(r.json)} (all set, none failed) but the open Camoucat browser silently dropped the 5-year cookie (it has: ${have.join(", ")}); ` +
          "a 399-day cookie is kept, so this fits the browsers' 400-day cookie cap; the engine's live cookie write neither caps the expiry nor checks that the browser kept the cookie",
      );
    } finally {
      await call("POST", `/api/v1/profiles/${cat.id}/stop`);
    }
  });

  test("Camouwolf: remote debugging gives a CDP endpoint; Playwright and raw CDP work; stop closes it", T, async () => {
    const s = await call("POST", `/api/v1/profiles/${wolf.id}/start`, { body: { remoteDebugging: true, url: `${web.url}/items` } });
    ok(s, "POST /start remoteDebugging");
    const { playwright: pw, cdp } = s.json.automation;
    assert.equal(pw.browserType, "chromium");
    assert.match(cdp?.url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/, `cdp.url: ${JSON.stringify(cdp)}`);
    const over = await playwright.chromium.connectOverCDP(cdp.url, { timeout: 60_000 });
    let page;
    await A.waitUntil(() => (page = over.contexts()[0]?.pages().find((p) => p.url().endsWith("/items"))), "the page over CDP", 30_000);
    assert.equal(await page.title(), "Items");
    await over.close();
    const ver = await new Promise((resolve, reject) => {
      const ws = new WebSocket(cdp.wsEndpoint);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
      ws.onmessage = (m) => {
        ws.close();
        resolve(JSON.parse(m.data));
      };
      ws.onerror = (e) => reject(new Error(`CDP websocket: ${e.message ?? e.type}`));
    });
    assert.match(ver.result?.product ?? "", /Chrome\//, `Browser.getVersion over raw CDP: ${JSON.stringify(ver)}`);
    const st = await call("POST", `/api/v1/profiles/${wolf.id}/stop`);
    ok(st, "POST /stop");
    assert.equal((await app.profile(wolf.id)).running, false, "closed when /stop answers");
    assert.equal((await app.profile(cat.id)).running, false, "API Cat is closed for the next check");
    const rd = await call("POST", `/api/v1/profiles/${cat.id}/start`, { body: { remoteDebugging: true } });
    assert.equal(rd.status, 400, `remoteDebugging on Camoucat: ${rd.status} ${rd.text}`);
  });

  test("kill (force close) closes a profile, and the profile opens again right away under control", T, async () => {
    const p = (await call("POST", "/api/v1/profiles", { body: { name: "Kill me", engine: "camoucat" } })).json.items[0];
    const browserPids = () =>
      processesUnder(app.work).filter((pid) => {
        try {
          const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
          return cmd.includes(p.id) && !cmd.includes("node");
        } catch {
          return false;
        }
      });
    try {
      ok(await call("POST", `/api/v1/profiles/${p.id}/start`, { body: { headless: true } }), "start");
      const k = await call("POST", `/api/v1/profiles/${p.id}/kill`);
      ok(k, "POST /kill");
      assert.equal(k.json.killed, true);
      await A.waitUntil(async () => !(await app.profile(p.id)).running, "the killed profile to be closed", 30_000);
      assert.deepEqual(browserPids(), [], "no browser process is left after kill");
      // Open it again at once, as someone who force-closed a stuck window does.
      const again = await call("POST", `/api/v1/profiles/${p.id}/start`, { body: { headless: true } });
      let tabs = null;
      if (again.status === 200) {
        await A.sleep(2500); // past the engine's 1.5 s clean-up timer after a kill
        tabs = await call("GET", `/api/v1/profiles/${p.id}/tabs`);
      }
      assert.ok(
        again.status === 200 && tabs?.status === 200,
        `BUG: opened again right after /kill, start answered ${again.status} ${again.text.slice(0, 200)}` +
          (tabs ? `, then GET /tabs ${tabs.status} ${tabs.text.slice(0, 120)}` : "") +
          `; the app says running=${(await app.profile(p.id)).running} while the engine forgot the browser (${browserPids().length} browser process(es) still up). ` +
          "engine/src/launch.ts kill() finishes the old session 1.5 s later with finish(), which checks and deletes sessions by id, so it drops the new session of the same profile",
      );
    } finally {
      await A.raw(app, "POST", `/api/v1/profiles/${p.id}/stop`);
      for (const pid of browserPids()) process.kill(pid, "SIGKILL");
      await A.waitUntil(() => browserPids().length === 0, "the orphaned browser to be gone", 30_000);
      await A.waitUntil(async () => !(await app.profile(p.id)).running, "the profile to be closed", 30_000);
    }
  });

  test("stop-all closes every open profile before it answers", T, async () => {
    for (const id of [cat.id, wolf.id]) ok(await call("POST", `/api/v1/profiles/${id}/start`, { body: { headless: true } }), "start headless");
    try {
      const r = await call("POST", "/api/v1/stop-all");
      ok(r, "POST /stop-all");
      assert.deepEqual([...r.json.stopped].sort(), [cat.id, wolf.id].sort(), "both are named as stopped");
      const still = (await A.raw(app, "GET", "/api/v1/running")).json.items.map((x) => x.name);
      const fp = await A.raw(app, "POST", `/api/v1/profiles/${cat.id}/fingerprint`, { body: {} });
      assert.deepEqual(
        still,
        [],
        `BUG: POST /stop-all answered {stopped: [...]} while ${still.join(", ")} still ran (a follow-up fingerprint call got ${fp.status} ${fp.text}); ` +
          "routes.rs stop_all() only asks the engine to close and does not wait for each profile to be down, unlike POST /profiles/{id}/stop",
      );
    } finally {
      await A.waitUntil(async () => (await A.raw(app, "GET", "/api/v1/running")).json.items.length === 0, "every profile to close after stop-all", 90_000);
    }
  });

  test("a profile whose proxy is down gives a clear client error, not a 500", T, async () => {
    const port = await freePort(); // nothing listens there
    const p = (await call("POST", "/api/v1/profiles", { body: { name: "Dead proxy", engine: "camoucat", proxy: `socks5://127.0.0.1:${port}` } })).json.items[0];
    const r = await call("POST", `/api/v1/profiles/${p.id}/start`, { body: { headless: true } });
    assert.equal(errorOf(r).code, "proxy_down", `the error says the proxy is down: ${r.status} ${r.text}`);
    assert.equal((await app.profile(p.id)).running, false, "the browser is not opened");
    assert.ok(
      r.status !== 500 && /proxy/i.test(errorOf(r).message ?? ""),
      `BUG: a dead proxy answers HTTP ${r.status} with the message ${JSON.stringify(errorOf(r).message)}: a server error with only host:port; ` +
        "api/mod.rs status_of() has no case for proxy_down/proxy_dns (launcher.rs check_proxy) and the message does not say what is wrong",
    );
  });

  test("cookies: import Netscape text, a bare array, replace; unreadable text is a 400", T, async () => {
    const b2 = (await call("GET", "/api/v1/profiles?search=batch%202")).json.items[0];
    const nets = "# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t2000000000\tnetscape_c\tv1\n";
    const t = await call("POST", `/api/v1/profiles/${b2.id}/cookies`, { body: { text: nets } });
    ok(t, "cookies from Netscape text");
    assert.equal(t.json.set, 1);
    assert.equal(t.json.live, false, "the profile is closed");
    ok(await call("POST", `/api/v1/profiles/${b2.id}/cookies`, { body: [{ name: "arr", value: "1", domain: "127.0.0.1", path: "/", expires: 2000000000 }] }), "cookies as a bare array");
    let names = (await call("GET", `/api/v1/profiles/${b2.id}/cookies`)).json.cookies.map((c) => c.name).sort();
    assert.deepEqual(names, ["arr", "netscape_c"]);
    ok(await call("POST", `/api/v1/profiles/${b2.id}/cookies`, { body: { text: nets.replace("netscape_c", "only_one"), replace: true } }), "replace");
    names = (await call("GET", `/api/v1/profiles/${b2.id}/cookies`)).json.cookies.map((c) => c.name);
    assert.deepEqual(names, ["only_one"], "replace drops the old cookies");
    const bad = await call("POST", `/api/v1/profiles/${b2.id}/cookies`, { body: { text: "garbage" } });
    assert.ok(bad.status >= 400, `unreadable cookies are refused: ${bad.status}`);
    assert.equal(
      bad.status,
      400,
      `BUG: unreadable cookie text answers HTTP ${bad.status} ${bad.text} (a server error, code "error"); the engine's bad_cookies error is not mapped, so routes.rs set_cookies never reaches its own 400`,
    );
  });

  test("trash, restore and delete for good", T, async () => {
    const b1 = (await call("GET", "/api/v1/profiles?search=batch%201")).json.items[0];
    const d = await call("DELETE", `/api/v1/profiles/${b1.id}`);
    ok(d, "DELETE (to the trash)");
    assert.equal(d.json.deleted, "trash");
    assert.ok((await call("GET", "/api/v1/profiles?trash=true")).json.items.some((x) => x.id === b1.id), "listed in the trash");
    assert.ok(!(await call("GET", "/api/v1/profiles")).json.items.some((x) => x.id === b1.id), "not listed among the profiles");
    const st = await call("POST", `/api/v1/profiles/${b1.id}/start`, { body: { headless: true } });
    assert.equal(st.status, 400, `a trashed profile does not open: ${st.status} ${st.text}`);
    const r = await call("POST", `/api/v1/profiles/${b1.id}/restore`);
    ok(r, "POST /restore");
    assert.ok((await call("GET", "/api/v1/profiles")).json.items.some((x) => x.id === b1.id), "back among the profiles");
    const gone = await call("DELETE", `/api/v1/profiles/${b1.id}?permanent=true`);
    ok(gone, "DELETE permanent");
    assert.equal(gone.json.deleted, "permanently");
    assert.equal((await call("GET", `/api/v1/profiles/${b1.id}`)).status, 404, "gone for good");
    assert.ok(!fs.existsSync(`${app.data}/profiles/${b1.id}`), "its folder is removed");
  });

  test("recipes, runs, tables and tasks through the API", T, async () => {
    const recipe = {
      name: "Scrape prices",
      steps: [
        { action: "navigate", url: `${web.url}/items` },
        { action: "extract", selector: "li.item", multiple: true, table: "API prices", fields: [{ name: "fruit", selector: ".n" }, { name: "price", selector: ".p" }] },
      ],
    };
    const c = await call("POST", "/api/v1/recipes", { body: recipe });
    ok(c, "POST /recipes");
    const bad = await call("POST", "/api/v1/recipes", { body: { name: "Bad", steps: [{ action: "bogus" }] } });
    assert.equal(bad.status, 400, `an unknown action: ${bad.status} ${bad.text}`);
    assert.ok((await call("GET", "/api/v1/recipes")).json.items.some((x) => x.id === c.json.id), "GET /recipes lists it");
    assert.equal((await call("GET", "/api/v1/recipes/Scrape%20prices")).json.id, c.json.id, "GET /recipes/{name}");
    const pr = await call("PATCH", `/api/v1/recipes/${c.json.id}`, { body: { description: "from the API test" } });
    ok(pr, "PATCH /recipes/{id}");
    assert.equal(pr.json.description, "from the API test");

    const run = await call("POST", `/api/v1/recipes/${c.json.id}/run`, { body: { profiles: ["API Cat"], wait: 300, headless: true, stepDelayMin: 0, stepDelayMax: 20 } });
    ok(run, "POST /recipes/{id}/run");
    assert.equal(run.json.state, "done", `the run ends: ${run.text.slice(0, 600)}`);
    assert.equal(run.json.ok, 1);
    assert.equal(run.json.rows, 3);
    const runs = await call("GET", `/api/v1/runs?recipe=${c.json.id}&limit=5`);
    ok(runs, "GET /runs");
    assert.equal(runs.json.items[0].id, run.json.id);
    assert.equal(runs.json.items[0].source, "api");
    ok(await call("GET", `/api/v1/runs/${run.json.id}`), "GET /runs/{id}");

    const tl = await call("GET", "/api/v1/tables");
    ok(tl, "GET /tables");
    assert.ok(tl.json.items.some((t) => t.name === "API prices" && t.rows === 3), `the table: ${tl.text.slice(0, 400)}`);
    const rows = await call("GET", "/api/v1/tables/API%20prices/rows");
    ok(rows, "GET /tables/{t}/rows");
    assert.deepEqual(rows.json.rows.map((r) => [r.fruit, r.price, r._profile]), [["Apple", "3", "API Cat"], ["Banana", "5", "API Cat"], ["Cherry", "8", "API Cat"]]);
    const add = await call("POST", "/api/v1/tables/API%20prices/rows", { body: { rows: [{ fruit: "Durian", price: "13" }] } });
    ok(add, "POST /tables/{t}/rows");
    assert.equal(add.json.added, 1);
    assert.equal((await call("GET", "/api/v1/tables/API%20prices/rows?search=durian")).json.total, 1, "search rows");

    // A long run, cancelled.
    await settle(cat.id);
    const long = (await call("POST", "/api/v1/recipes", { body: { name: "Long wait", steps: [{ action: "navigate", url: `${web.url}/items` }, { action: "wait", ms: 120000 }] } })).json;
    const lr = await call("POST", `/api/v1/recipes/${long.id}/run`, { body: { profiles: ["API Cat"], headless: true } });
    ok(lr, "start a long run");
    await A.waitUntil(async () => (await A.raw(app, "GET", `/api/v1/runs/${lr.json.id}`)).json.profiles.every((p) => p.state === "running"), "the long run to be going", 120_000);
    const cancel = await call("POST", `/api/v1/runs/${lr.json.id}/cancel`);
    ok(cancel, "POST /runs/{id}/cancel");
    const fin = (await call("GET", `/api/v1/runs/${lr.json.id}?wait=60`)).json;
    assert.equal(fin.state, "cancelled", `the cancelled run: ${JSON.stringify(fin).slice(0, 500)}`);

    // A task (made as the window makes it), run through the API.
    await settle(cat.id);
    const task = await app.invoke("task_save", { task: { name: "API task", kind: "recipe", run: { recipeId: c.json.id, profileIds: [cat.id], headless: true, outputTable: "API task out" }, schedule: { kind: "manual" } } });
    const tasks = await call("GET", "/api/v1/tasks");
    ok(tasks, "GET /tasks");
    assert.ok(tasks.json.tasks.some((t) => t.id === task.id), "GET /tasks lists it");
    const tr = await call("POST", `/api/v1/tasks/${task.id}/run`);
    ok(tr, "POST /tasks/{id}/run");
    assert.equal(tr.json.taskName, "API task");
    const tdone = (await call("GET", `/api/v1/runs/${tr.json.id}?wait=180`)).json;
    assert.equal(tdone.state, "done", `the task's run: ${JSON.stringify(tdone).slice(0, 500)}`);
    assert.equal(tdone.ok, 1);
    assert.equal(tdone.rows, 3, "the task's run extracted the 3 prices");
    assert.equal((await call("GET", "/api/v1/tables/API%20prices/rows")).json.total, 7, "3 + 1 + 3 rows in the recipe's table");

    const dt = await call("DELETE", "/api/v1/tables/API%20prices");
    ok(dt, "DELETE /tables/{t}");
    assert.equal((await call("GET", "/api/v1/tables/API%20prices/rows")).status, 404, "the table is gone");
    const dr = await call("DELETE", `/api/v1/recipes/${c.json.id}`);
    ok(dr, "DELETE /recipes/{id}");
    assert.equal((await call("GET", `/api/v1/recipes/${c.json.id}`)).status, 404, "the recipe is gone");
  });

  test("the user in the AI agent's loop: a question answered over the API; a profile taken over and given back", T, async () => {
    // A local fake model that asks once (never a real provider).
    const model = await A.fakeOpenAi((body) =>
      (body.messages ?? []).some((m) => m.role === "tool") ? { text: "thanks" } : { calls: [{ name: "ask_user", args: { question: "Which shop?", choices: ["A", "B"] } }] },
    );
    try {
      await app.invoke("agent_settings_save", { input: { provider: "openai", openaiBaseUrl: model.baseUrl, openaiModel: "fake-model", openaiKey: "sk-test-not-a-real-key-0000" } });
      const c = await app.invoke("agent_chat_new", { title: null, profiles: null });
      await app.invoke("agent_send", { id: c.id, text: "ask me" });
      let q;
      await A.waitUntil(async () => (q = (await call("GET", "/api/v1/agent/handoff")).json.questions[0]), "the agent's question", 60_000);
      assert.deepEqual([q.chatId, q.text, q.choices], [c.id, "Which shop?", ["A", "B"]]);
      const a = await call("POST", `/api/v1/agent/questions/${q.id}/answer`, { body: { answer: "B" } });
      ok(a, "POST /agent/questions/{id}/answer");
      await A.waitUntil(async () => (await app.invoke("agent_chat_get", { id: c.id })).state !== "running", "the chat to finish", 60_000);
      assert.equal(model.chats().at(-1).body.messages.at(-1).content, "The user answered: B");
    } finally {
      await model.close();
    }

    await settle(cat.id);
    ok(await call("POST", `/api/v1/profiles/${cat.id}/start`, { body: { headless: true } }), "POST /start");
    try {
      const t = await call("POST", `/api/v1/profiles/${cat.id}/take-control`, { body: { reason: "a captcha" } });
      ok(t, "POST /take-control");
      assert.deepEqual([t.json.profileId, t.json.by, t.json.reason], [cat.id, "user", "a captcha"]);
      assert.equal((await call("GET", "/api/v1/agent/handoff")).json.holds[0].profileId, cat.id);
      const refused = A.toolText(await A.mcpTool(app, "browser_snapshot", { profile: cat.id }));
      assert.match(refused, /The user has taken control of .* \(a captcha\)/);
      const back = await call("POST", `/api/v1/profiles/${cat.id}/return-control`, { body: { note: "done" } });
      ok(back, "POST /return-control");
      assert.equal(back.json.returned, cat.id);
      assert.deepEqual((await call("GET", "/api/v1/agent/handoff")).json.holds, []);
      const again = await call("POST", `/api/v1/profiles/${cat.id}/return-control`, { body: {} });
      assert.deepEqual([again.status, errorOf(again).code], [409, "not_held"]);
    } finally {
      await call("POST", `/api/v1/profiles/${cat.id}/stop`);
    }
  });

  test("every route in GET /api/v1 was called with success", T, async () => {
    assert.deepEqual(tracker.missing(), [], "routes never exercised with a 2xx answer");
  });

  test("a new token replaces the old one; MCP can be switched off; turning the API off removes api.json and closes the port", T, async () => {
    const old = app.apiToken;
    const s = await app.invoke("api_regenerate_token");
    assert.ok(s.apiToken && s.apiToken !== old, "a new token");
    app.apiToken = s.apiToken;
    await A.waitUntil(async () => (await A.raw(app, "GET", "/api/v1/status")).status === 200, "the new token to work", 20_000);
    assert.equal((await A.raw(app, "GET", "/api/v1/status", { token: old })).status, 401, "the old token is refused");
    assert.equal(A.readJson(`${app.data}/api.json`).token, app.apiToken, "api.json has the new token");

    await app.invoke("update_settings", { patch: { mcpEnabled: false } });
    const off = await A.mcp(app, "ping");
    assert.equal(off.status, 403, `MCP off: ${off.status} ${off.text}`);
    assert.equal(off.json?.error?.code, -32000, "a JSON-RPC error");
    await app.invoke("update_settings", { patch: { mcpEnabled: true } });
    assert.equal((await A.mcp(app, "ping")).status, 200, "MCP on again");

    await app.invoke("update_settings", { patch: { apiEnabled: false } });
    await A.waitUntil(() => !fs.existsSync(`${app.data}/api.json`), "api.json to be removed", 20_000);
    const refused = await A.raw(app, "GET", "/api/v1/status").then(
      (r) => `HTTP ${r.status}`,
      (e) => e.cause?.code ?? e.message,
    );
    assert.equal(refused, "ECONNREFUSED", "nothing listens once the API is off");
    const st = await app.invoke("api_status");
    assert.equal(st.running, false);

    const port = await freePort();
    await app.invoke("update_settings", { patch: { apiEnabled: true, apiPort: port } });
    await A.waitUntil(() => fs.existsSync(`${app.data}/api.json`) && A.readJson(`${app.data}/api.json`).port === port, "api.json on the new port", 20_000);
    app.apiPort = port;
    assert.equal((await A.raw(app, "GET", "/api/v1/status")).status, 200, "the API answers on the new port");
  });
});
