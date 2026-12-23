// The launch guard (PLAN M2): with Settings › "Chặn mở profile khi không có
// proxy" (requireProxy) on, a profile that would browse from this machine's
// own IP does not open, whichever way it is opened: the window, the REST API
// (412 no_proxy), MCP and a recipe run. A profile or a group marked "allow
// direct connection" opens; so does a profile with a proxy. A proxy that is
// set but dead keeps its own error (proxy_down) and never turns into a direct
// launch.
//
// Local only: a recording web server and a test HTTP proxy that routes
// *.camou.test to it. Nothing leaves the machine.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { root, waitUntil } from "./harness.mjs";
import * as A from "./automation-helpers.mjs";
import { history } from "./proxy-app.mjs";
import { deadPort, routeTo, startProxy, startWeb } from "./proxy-servers.mjs";

const vi = JSON.parse(fs.readFileSync(path.join(root, "src", "locales", "vi.json"), "utf8"));
const T = { timeout: 300_000 };
// Set by hand, so no launch looks the exit IP up (no GeoIP lookups to the internet).
const LOCAL = { timezone: { mode: "manual", value: "Europe/London" }, locale: { mode: "manual", value: "en-GB" }, geolocation: { mode: "block", latitude: 0, longitude: 0, accuracy: 100 } };

let app;
let web;
let proxy;
let group;
const P = {};

before(async () => {
  web = await startWeb();
  proxy = await startProxy({ name: "guard", kinds: ["http"], route: routeTo({ web, internet: false }) });
  app = await A.startAutomationApp({ name: "launch-guard", settings: { requireProxy: true } });
  P.direct = await app.createProfile({ ...LOCAL, name: "Guard direct" });
  P.proxied = await app.createProfile({ ...LOCAL, name: "Guard proxied", proxy: proxy.settings("http") });
  P.allowed = await app.createProfile({ ...LOCAL, name: "Guard allowed", allowDirect: true });
  group = await app.api("POST", "/api/v1/groups", { name: "Guard home", allowDirect: true });
  P.grouped = await app.createProfile({ ...LOCAL, name: "Guard grouped", groupId: group.id });
  P.bypass = await app.createProfile({ ...LOCAL, name: "Guard bypass", proxy: { ...proxy.settings("http"), bypass: ["*"] } });
  P.dead = await app.createProfile({ ...LOCAL, name: "Guard dead", proxy: { kind: "http", host: "127.0.0.1", port: await deadPort() } });
}, { timeout: 600_000 });

after(async () => {
  await app?.stop();
  await A.closeServers(web, proxy);
});

const running = async (id) => (await app.profile(id)).running;

/** POST /start without throwing: {status, json}. */
const start = (id, body = { headless: true }) => A.raw(app, "POST", `/api/v1/profiles/${id}/start`, { body });

async function stop(id) {
  await app.stopProfile(id).catch(() => {});
}

describe("the setting", () => {
  test("is kept in the settings file as requireProxy, and a group keeps allowDirect", async () => {
    assert.equal((await app.invoke("get_settings")).requireProxy, true);
    assert.equal(group.allowDirect, true, `POST /groups takes allowDirect: ${JSON.stringify(group)}`);
    assert.equal((await app.profile(P.allowed.id)).allowDirect, true, "the profile keeps allowDirect");
    assert.equal((await app.profile(P.direct.id)).allowDirect, false, "off unless set");
  });
});

describe("the REST API", () => {
  test("refuses a profile without a proxy with 412 no_proxy and a message that says how to fix it", T, async () => {
    const r = await start(P.direct.id);
    assert.equal(r.status, 412, r.text);
    assert.equal(r.json?.error?.code, "no_proxy", r.text);
    const msg = r.json.error.message;
    assert.match(msg, /Guard direct/, "names the profile");
    assert.match(msg, /no proxy or VPN/);
    assert.match(msg, /Allow direct connection/, "says how to let it open");
    assert.equal(await running(P.direct.id), false, "nothing opened");
    const h = await history(app, P.direct.id);
    assert.ok(h.some((e) => e.kind === "launch_failed" && /no_proxy/.test(JSON.stringify(e))), `the refusal is in the history: ${JSON.stringify(h)}`);
  });

  test("a bypass list that covers every site counts as no proxy", T, async () => {
    const r = await start(P.bypass.id);
    assert.equal(r.status, 412, r.text);
    assert.equal(r.json?.error?.code, "no_proxy");
    assert.match(r.json.error.message, /bypass list/);
    assert.equal(await running(P.bypass.id), false);
  });

  test("a dead proxy keeps its own error and never opens direct", T, async () => {
    const before = web.requests.length;
    const r = await start(P.dead.id);
    assert.equal(r.status, 502, r.text);
    assert.equal(r.json?.error?.code, "proxy_down", r.text);
    assert.equal(await running(P.dead.id), false);
    assert.equal(web.requests.length, before, "nothing reached the web server");
  });

  test("a profile with a proxy opens and browses through it", T, async () => {
    const { browser, page } = await app.launch(P.proxied.id, { headless: true });
    try {
      await page.goto("http://guard.camou.test/through-proxy", { timeout: 60_000 });
      assert.equal(await page.title(), "Test page");
      assert.ok(proxy.log.some((e) => e.host === "guard.camou.test" && e.ok), `through the proxy: ${JSON.stringify(proxy.log.slice(-5))}`);
      assert.ok(web.hits("guard.camou.test", "/through-proxy").length > 0, "the page came from the web server");
    } finally {
      await browser.close().catch(() => {});
      await stop(P.proxied.id);
    }
  });

  test("a profile allowed to run direct opens, and so does one in an allowed group", T, async () => {
    for (const p of [P.allowed, P.grouped]) {
      const { browser, page, started } = await app.launch(p.id, { headless: true });
      try {
        assert.equal(started, true, `${p.name} opened`);
        const route = `/direct-${p.id}`;
        await page.goto(`${web.url}${route}`, { timeout: 60_000 });
        assert.equal(await page.title(), "Test page");
        assert.ok(web.requests.some((r) => r.url === route), `${p.name} reached the page directly`);
      } finally {
        await browser.close().catch(() => {});
        await stop(p.id);
      }
    }
  });
});

describe("automation", () => {
  test("MCP start_profile is refused with the same code", T, async () => {
    const res = await A.mcpTool(app, "start_profile", { profile: P.direct.id });
    assert.equal(res.isError, true, JSON.stringify(res));
    const text = A.toolText(res);
    assert.match(text, /no_proxy/, text);
    assert.match(text, /Allow direct connection/, text);
    assert.equal(await running(P.direct.id), false);
  });

  test("a recipe run fails for that profile with no_proxy and opens nothing", T, async () => {
    const recipe = await app.api("POST", "/api/v1/recipes", { name: "Guard recipe", steps: [{ action: "navigate", url: `${web.url}/recipe` }] });
    const run = await app.api("POST", `/api/v1/recipes/${recipe.id}/run`, { profiles: [P.direct.id], headless: true });
    let r;
    await waitUntil(async () => (r = (await A.raw(app, "GET", `/api/v1/runs/${run.id}`)).json)?.state !== "running", "the run to end", 120_000, 500);
    assert.equal(r.ok ?? 0, 0, JSON.stringify(r).slice(0, 600));
    const err = r.profiles?.[0]?.error ?? "";
    assert.match(err, /no_proxy/, JSON.stringify(r.profiles));
    assert.ok(!web.requests.some((x) => x.url === "/recipe"), "the recipe's page was never loaded");
    assert.equal(await running(P.direct.id), false);
  });
});

describe("the window", () => {
  test("the Open button is refused with a toast that leads to the profile's Proxy tab", T, async () => {
    const s = app.session;
    await assert.rejects(app.invoke("profile_launch", { id: P.direct.id }), /\[no_proxy\]/, "the command the window calls is refused too");
    await (await s.waitFor("nav button", vi.nav.profiles)).click();
    await s.waitFor("[data-profile]", "Guard direct", 30_000);
    // The row's own Open button (shown on hover: clicked from the page).
    const clicked = await s.run(
      `const row = [...document.querySelectorAll("[data-profile]")].find((r) => r.innerText.includes(arguments[0]));
       const b = row && [...row.querySelectorAll("button")].find((b) => b.innerText.trim() === arguments[1]);
       b?.click();
       return !!b;`,
      "Guard direct",
      vi.profiles.run.open,
    );
    assert.ok(clicked, "the row has an Open button");
    let toast = "";
    await waitUntil(async () => {
      toast = await s.run(`return document.querySelector("[aria-live=polite]")?.innerText ?? "";`);
      return toast.includes("Đã chặn mở");
    }, "the toast saying the launch was blocked", 30_000);
    assert.ok(toast.includes(vi.profiles.guard.openProxy), `the toast offers "${vi.profiles.guard.openProxy}": ${toast}`);
    await (await s.button(vi.profiles.guard.openProxy)).click();
    const dialog = await s.waitFor('[role="dialog"]', vi.profiles.guard.allowDirect, 15_000);
    assert.ok(dialog, "the profile's settings opened on its Proxy tab");
    await (await s.button(vi.common.cancel)).click();
    assert.equal(await running(P.direct.id), false);
  });

  test("turned off, the same profile opens on the machine's own connection", T, async () => {
    await app.invoke("update_settings", { patch: { requireProxy: false } });
    try {
      const { browser, page } = await app.launch(P.direct.id, { headless: true });
      try {
        await page.goto(`${web.url}/guard-off`, { timeout: 60_000 });
        assert.equal(await page.title(), "Test page");
      } finally {
        await browser.close().catch(() => {});
        await stop(P.direct.id);
      }
    } finally {
      await app.invoke("update_settings", { patch: { requireProxy: true } });
    }
    const r = await start(P.direct.id);
    assert.equal(r.status, 412, "on again: refused again");
  });
});
