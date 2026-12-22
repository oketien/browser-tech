// Checking proxies (PLAN group F, 55) and changing a running profile's exit
// (57: a rotation group, the provider's change-IP link, a timer).
//
// The checks run through local test proxies. What they look up is answered
// locally: ip-api.com (plain HTTP, through the proxy) by a fake that says the
// exit is 81.2.69.142 in London, and the HTTPS side (the TLS handshake to
// www.google.com that times a proxy, api.ipify.org...) by a server with a
// certificate of a test CA the app is told to trust. Nothing leaves the machine.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { waitUntil, workRoot } from "./harness.mjs";
import { control, history, installGeoip, startPatientApp } from "./proxy-app.mjs";
import { EGRESS, FAKE_INTERNET_HOSTS, deadPort, makeCerts, routeTo, startFakeInternet, startFakeIpApi, startProxy, startWeb } from "./proxy-servers.mjs";

const LOGIN_A = { username: "alpha", password: "a-pass" };
const LOGIN_B = { username: "bravo", password: "b:pass" };

let app;
let dir;
let certs;
let web;
let ipApi;
let internet;
const px = {};
const changeIp = { hits: [], status: 200 };

before(async () => {
  dir = fs.mkdtempSync(path.join(workRoot, "proxy-check-certs-"));
  certs = makeCerts(dir, { names: FAKE_INTERNET_HOSTS });
  web = await startWeb({
    // The provider's change-IP link.
    "/change-ip": (req, res, body, entry) => {
      changeIp.hits.push(entry);
      res.writeHead(changeIp.status, { "Content-Type": "text/plain" });
      res.end(changeIp.status === 200 ? "ip changed" : "no");
    },
  });
  ipApi = await startFakeIpApi();
  internet = await startFakeInternet({ certs });
  const route = routeTo({ web, ipApi, lookups: internet, internet: false });
  // Where ip-api.com is unreachable: the check falls back to api.ipify.org and the GeoIP database.
  const noIpApi = routeTo({ web, lookups: internet, internet: false });
  px.http = await startProxy({ name: "http", kinds: ["http"], auth: LOGIN_A, route });
  px.https = await startProxy({ name: "https", kinds: ["http"], auth: LOGIN_A, route, tls: { key: certs.key, cert: certs.cert } });
  px.socks4 = await startProxy({ name: "socks4", kinds: ["socks4"], auth: { username: "id4", password: "" }, route });
  px.socks5 = await startProxy({ name: "socks5", kinds: ["socks5"], auth: LOGIN_B, route, udp: true });
  px.socks5open = await startProxy({ name: "socks5open", kinds: ["socks5"], route });
  px.nowhere = await startProxy({ name: "nowhere", kinds: ["http"], route: () => null });
  px.fallback = await startProxy({ name: "fallback", kinds: ["socks5"], route: noIpApi });
  app = await startPatientApp({ name: "proxy-check", env: { NODE_EXTRA_CA_CERTS: certs.caFile } });
});

after(async () => {
  await app?.stop();
  for (const s of [web, ipApi, internet, ...Object.values(px)]) await s?.close().catch(() => {});
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const list = () => app.invoke("proxies_list");
const save = (entry) => app.invoke("proxies_save", { entry: { name: "", kind: "http", host: "", port: 0, username: "", password: "", group: "", tags: [], notes: "", rotateUrl: "", config: "", ...entry } });
const checkIds = (ids, lookup = true) => app.invoke("proxies_check", { ids, lookup });

describe("checking proxies: alive or dead, exit IP, country, latency (55)", () => {
  const saved = {};
  before(async () => {
    for (const [key, kind] of [
      ["http", "http"],
      ["https", "https"],
      ["socks4", "socks4"],
      ["socks5", "socks5"],
      ["socks5open", "socks5"],
    ]) {
      saved[key] = await save({ name: `Check ${key}`, ...px[key].settings(kind) });
    }
  });

  test("every kind of live proxy is found alive, with the exit's IP, place, ISP and a latency", async () => {
    for (const p of Object.values(px)) p.reset();
    const ids = Object.values(saved).map((e) => e.id);
    const res = await checkIds(ids);
    assert.deepEqual(res, { total: ids.length, alive: ids.length }, "the check reports all of them alive");
    const byId = new Map((await list()).map((e) => [e.id, e]));
    for (const [key, e] of Object.entries(saved)) {
      const c = byId.get(e.id)?.check;
      assert.ok(c, `${key}: the result is kept on the proxy`);
      assert.equal(c.ok, true, `${key}: alive (${c.error})`);
      assert.equal(c.ip, "81.2.69.142", `${key}: the exit IP ip-api saw`);
      assert.equal(c.countryCode, "GB", `${key}: country code`);
      assert.equal(c.country, "United Kingdom", `${key}: country`);
      assert.equal(c.city, "London", `${key}: city`);
      assert.equal(c.timezone, "Europe/London", `${key}: timezone`);
      assert.equal(c.isp, "Camou Test ISP", `${key}: ISP`);
      assert.equal(c.asn, "AS64500", `${key}: ASN`);
      assert.equal(c.type, "residential", `${key}: kind of address`);
      assert.equal(typeof c.latencyMs, "number", `${key}: a latency`);
      assert.ok(c.latencyMs >= 0 && c.latencyMs < 20_000, `${key}: latency ${c.latencyMs} ms`);
      assert.ok(Date.now() - Date.parse(c.checkedAt) < 120_000, `${key}: checked just now (${c.checkedAt})`);
      // The check really went through this proxy.
      const log = px[key].log;
      assert.ok(log.some((x) => x.host === "www.google.com" && x.port === 443 && x.ok), `${key}: the latency handshake went through the proxy`);
      assert.ok(log.some((x) => x.host === "ip-api.com" && x.ok), `${key}: the lookup went through the proxy`);
    }
  });

  test("a proxy that does not answer is dead, with the reason", async () => {
    const e = await save({ name: "Dead", kind: "socks5", host: "127.0.0.1", port: await deadPort() });
    assert.deepEqual(await checkIds([e.id]), { total: 1, alive: 0 });
    const c = (await list()).find((x) => x.id === e.id).check;
    assert.equal(c.ok, false, "dead");
    assert.equal(c.ip, null, "no exit IP");
    assert.equal(c.latencyMs, null, "no latency");
    assert.match(String(c.error), /refused|ECONNREFUSED|not answer|connect/i, `the reason: ${c.error}`);
  });

  test("a wrong password is dead, and says the login was refused", async () => {
    const e = await save({ name: "Wrong login", ...px.http.settings("http", { password: "wrong" }) });
    await checkIds([e.id]);
    const c = (await list()).find((x) => x.id === e.id).check;
    assert.equal(c.ok, false, "a proxy that refuses the login is not alive");
    assert.match(String(c.error), /407|login|password/i, `the reason names the login: ${c.error}`);
  });

  test("a proxy that answers but reaches nothing is dead", async () => {
    const e = await save({ name: "Reaches nothing", ...px.nowhere.settings("http") });
    await checkIds([e.id]);
    const c = (await list()).find((x) => x.id === e.id).check;
    assert.equal(c.ok, false, "not alive");
    assert.ok(c.error, `with a reason: ${c.error}`);
  });

  test("without ip-api the exit IP comes from api.ipify.org, and the place from the GeoIP database", async () => {
    await installGeoip(app);
    const where = await app.engine("geoip.lookup", { ip: "81.2.69.142" }).catch((e) => ({ error: e.message }));
    const e = await save({ name: "Fallback", ...px.fallback.settings("socks5") });
    await checkIds([e.id]);
    const c = (await list()).find((x) => x.id === e.id).check;
    assert.equal(c.ok, true, `alive: ${c.error}`);
    assert.equal(c.ip, "81.2.69.142", "the IP api.ipify.org gave through the proxy");
    assert.ok(internet.requests.some((r) => r.host === "api.ipify.org"), "api.ipify.org was asked");
    assert.equal(c.countryCode, "GB", `country from the GeoIP database (geoip.lookup: ${JSON.stringify(where).slice(0, 300)})`);
    assert.ok(c.timezone, "a timezone from the GeoIP database");
  });

  test("an unsaved proxy (the profile form) can be checked too", async () => {
    const c = await app.invoke("proxies_check_settings", { proxy: { ...px.socks5.settings("socks5"), certificates: [], bypass: [], config: "", proxyId: null, rotateGroup: null, rotateLink: false, rotateEveryMin: 0 } });
    assert.equal(c.ok, true, `alive: ${c.error}`);
    assert.equal(c.ip, "81.2.69.142");
    assert.equal(c.countryCode, "GB");
  });
});

describe("changing a running profile's exit (57)", () => {
  let A;
  let B;
  before(async () => {
    A = await save({ name: "Exit A", group: "Rotating", rotateUrl: `${web.url}/change-ip?key=abc`, ...px.http.settings("http") });
    B = await save({ name: "Exit B", group: "Rotating", ...px.socks5.settings("socks5") });
  });

  async function open(name, engine, proxy) {
    const p = await app.createProfile({ name, engine, proxy });
    const run = await app.launch(p.id);
    return { id: p.id, ...run };
  }
  async function close(run) {
    if (!run) return;
    await run.browser.close().catch(() => {});
    await app.stopProfile(run.id).catch(() => {});
  }
  /** Loads a fresh page and says which test proxy carried it. */
  async function via(run, label) {
    const host = `${label}.camou.test`;
    await run.page.goto(`http://${host}/via`, { timeout: 30_000 });
    assert.equal(await run.page.textContent("#remote"), EGRESS, `${host} came through a proxy`);
    const by = Object.entries(px).filter(([, p]) => p.log.some((x) => x.host === host && x.ok)).map(([k]) => k);
    return by;
  }

  for (const engine of ["camoucat", "camouwolf"]) {
    test(`${engine}: "change now" moves to the next proxy of the group and back, and the history says so`, async () => {
      let run;
      try {
        run = await open(`Rotate ${engine}`, engine, { proxyId: A.id, rotateGroup: "Rotating" });
        assert.deepEqual(await via(run, `r0-${engine}`), ["http"], "it starts on its own proxy (A)");
        const r1 = await control(app, run.id, "rotate");
        assert.match(String(r1.proxy), new RegExp(`${px.socks5.port}`), `the answer names proxy B: ${JSON.stringify(r1)}`);
        assert.deepEqual(await via(run, `r1-${engine}`), ["socks5"], "after the change pages go through B");
        const t = await control(app, run.id, "traffic");
        assert.match(String(t.proxy?.upstream), new RegExp(`:${px.socks5.port}$`), `the traffic view shows B now: ${JSON.stringify(t.proxy)}`);
        await control(app, run.id, "rotate");
        assert.deepEqual(await via(run, `r2-${engine}`), ["http"], "the next change goes round to A again");
        const h = await history(app, run.id);
        assert.ok(h.filter((x) => x.kind === "rotated").length >= 2, `two "rotated" entries in the history: ${JSON.stringify(h.slice(0, 4))}`);
      } finally {
        await close(run);
      }
    });
  }

  test("the change-IP link is called, and a failing link is reported", async () => {
    let run;
    try {
      run = await open("Change link", "camouwolf", { proxyId: A.id, rotateLink: true });
      changeIp.hits.length = 0;
      changeIp.status = 200;
      const r = await control(app, run.id, "rotate");
      assert.equal(r.link?.status, 200, `the link answered 200: ${JSON.stringify(r)}`);
      assert.equal(changeIp.hits.length, 1, "the provider's link was called once");
      assert.equal(changeIp.hits[0].url, "/change-ip?key=abc", "with its query string");
      assert.deepEqual(await via(run, "after-link"), ["http"], "the profile keeps its proxy");
      changeIp.status = 500;
      await assert.rejects(control(app, run.id, "rotate"), /answered 500/, "a link that fails is reported, with its status");
    } finally {
      changeIp.status = 200;
      await close(run);
    }
  });

  test("a profile without rotation says so when asked to change", async () => {
    let run;
    try {
      run = await open("No rotation", "camoucat", { proxyId: B.id });
      await assert.rejects(control(app, run.id, "rotate"), /no proxy rotation/);
    } finally {
      await close(run);
    }
  });

  test("with a timer, the exit changes by itself every minute", async () => {
    let run;
    try {
      run = await open("Timed rotation", "camoucat", { proxyId: A.id, rotateGroup: "Rotating", rotateEveryMin: 1 });
      assert.deepEqual(await via(run, "timed-0"), ["http"], "starts on A");
      const t0 = Date.now();
      await waitUntil(async () => (await history(app, run.id)).some((x) => x.kind === "rotated"), "a rotation by the timer", 100_000);
      assert.ok(Date.now() - t0 > 30_000, "not before its time");
      assert.deepEqual(await via(run, "timed-1"), ["socks5"], "then pages go through B");
    } finally {
      await close(run);
    }
  });
});
