// A profile placed where its proxy exits (PLAN group F, 63: timezone,
// language and position from the proxy's IP, with the GeoIP database), and
// the per-profile network options (52: DNS over HTTPS, the ad blocker).
//
// The exit IP the app looks up through the proxy (api.ipify.org...) is
// answered locally with a test CA the app is told to trust: first
// 133.242.0.3 (Tokyo in the GeoIP database), later 200.160.2.3 (São Paulo).
// The DoH resolver is local too (RFC 8484, a certificate of the test CA that
// the profile carries), and answers names nothing else resolves.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { workRoot } from "./harness.mjs";
import { history, installGeoip, startPatientApp } from "./proxy-app.mjs";
import { EGRESS, FAKE_INTERNET_HOSTS, makeCerts, routeTo, startDoh, startFakeInternet, startFakeIpApi, startProxy, startWeb } from "./proxy-servers.mjs";

const ENGINES = ["camoucat", "camouwolf"];
const TOKYO = { ip: "133.242.0.3", timezone: "Asia/Tokyo", language: "ja", latitude: 35.69, longitude: 139.69, offset: -540 };
const SAO_PAULO = { ip: "200.160.2.3", timezone: "America/Sao_Paulo", language: "pt" };
// Paths EasyList (in the ad blocker's bundled lists) blocks anywhere: "/ads/banners/*$image" and "/advert.".
const AD_PATHS = ["/ads/banners/top.gif", "/advert.gif"];
// A place set by hand: no exit-IP lookup, so these profiles need no proxy to look it up through.
const HERE_BY_HAND = {
  timezone: { mode: "manual", value: "Europe/Paris" },
  locale: { mode: "manual", value: "fr-FR" },
  geolocation: { mode: "manual", latitude: 48.8566, longitude: 2.3522, accuracy: 30 },
};

let app;
let dir;
let certs;
let web;
let ipApi;
let internet;
let proxy;
let doh;

/** What a page sees of where it is. */
const whereAmI = () =>
  new Promise((resolve) => {
    const out = {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      offset: new Date(2026, 0, 15).getTimezoneOffset(),
      language: navigator.language,
      languages: [...navigator.languages],
      intlLocale: Intl.DateTimeFormat().resolvedOptions().locale,
    };
    if (!navigator.geolocation) return resolve({ ...out, geo: { error: "no geolocation" } });
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ ...out, geo: { latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy } }),
      (e) => resolve({ ...out, geo: { error: e.code } }),
      { timeout: 8000 },
    );
  });

before(async () => {
  dir = fs.mkdtempSync(path.join(workRoot, "proxy-geo-"));
  certs = makeCerts(path.join(dir, "certs"), { names: FAKE_INTERNET_HOSTS });
  web = await startWeb({
    "/ads": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><title>Ads</title><p id="ok">page</p>${AD_PATHS.map((p) => `<img src="${p}?t=${Date.now()}">`).join("")}`);
    },
  }, { tls: { key: certs.key, cert: certs.cert } });
  ipApi = await startFakeIpApi();
  internet = await startFakeInternet({ certs, ip: TOKYO.ip });
  proxy = await startProxy({ name: "geo", kinds: ["socks5"], route: routeTo({ web, ipApi, lookups: internet, internet: false }) });
  doh = await startDoh((name) => (name.endsWith(".camou.test") ? ["127.0.0.1"] : null), { key: certs.key, cert: certs.cert });
  app = await startPatientApp({ name: "proxy-geo", env: { NODE_EXTRA_CA_CERTS: certs.caFile } });
});

after(async () => {
  await app?.stop();
  for (const s of [web, ipApi, internet, proxy, doh]) await s?.close().catch(() => {});
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/** The test proxy, with the test CA trusted (pages are HTTPS: the Geolocation API needs a secure page). */
const viaProxy = () => proxy.settings("socks5", { certificates: [certs.caPem] });

async function open(name, engine, settings) {
  const p = await app.createProfile({ name, engine, ...settings });
  const t0 = Date.now();
  const run = await app.launch(p.id);
  return { id: p.id, ...run, openedIn: Date.now() - t0 };
}
async function close(run) {
  if (!run) return;
  await run.browser.close().catch(() => {});
  await app.stopProfile(run.id).catch(() => {});
}

describe("timezone, language and position from the proxy's IP (63)", () => {
  test("with no GeoIP database, a proxied Camoucat profile opens as the app says: no download, nothing taken from the IP", async () => {
    const status0 = await app.engine("geoip.status");
    assert.equal(status0.installed, false, "a new sandbox starts without the database");
    let run;
    try {
      run = await open("No database", "camoucat", { proxy: viaProxy() });
      const opened = (await history(app, run.id)).find((x) => x.kind === "opened");
      assert.equal(opened?.detail?.geoip, false, "the app opened it without GeoIP (and shows the 'GeoIP database is not downloaded' notice)");
      const where = await run.page.evaluate(whereAmI);
      const status1 = await app.engine("geoip.status");
      assert.ok(
        !status1.installed && where.timezone !== TOKYO.timezone,
        `the launch took ${(run.openedIn / 1000).toFixed(1)} s and downloaded the GeoIP database itself (installed: ${status1.installed}, ${status1.size} bytes), then took the timezone from the IP (${where.timezone}), while the app recorded geoip=false and tells the user the database is missing`,
      );
    } finally {
      await close(run);
    }
  });

  for (const engine of ENGINES) {
    test(`${engine}: a proxied profile on "automatic" takes the exit's timezone, language and position`, async () => {
      assert.ok((await installGeoip(app)).installed, "GeoIP database in place");
      internet.exit = TOKYO.ip;
      let run;
      try {
        run = await open(`Tokyo ${engine}`, engine, { proxy: viaProxy() });
        await run.page.goto(`https://geo-${engine}.camou.test/where`, { timeout: 30_000 });
        assert.equal(await run.page.textContent("#remote"), EGRESS, "the page came through the proxy");
        const w = await run.page.evaluate(whereAmI);
        assert.equal(w.timezone, TOKYO.timezone, `timezone: ${JSON.stringify(w)}`);
        assert.equal(w.offset, TOKYO.offset, "the clock's offset matches the timezone");
        assert.match(w.language, new RegExp(`^${TOKYO.language}\\b`), `language: ${JSON.stringify(w)}`);
        assert.ok(!w.geo.error, `a position is given without asking: ${JSON.stringify(w.geo)}`);
        assert.ok(Math.abs(w.geo.latitude - TOKYO.latitude) < 1 && Math.abs(w.geo.longitude - TOKYO.longitude) < 1, `position near the exit: ${JSON.stringify(w.geo)}`);
        const opened = (await history(app, run.id)).find((x) => x.kind === "opened");
        assert.equal(opened?.detail?.geoip, true, "the history says GeoIP was used");
      } finally {
        await close(run);
      }
    });
  }

  test("another exit IP gives another place, at the next opening", async () => {
    internet.exit = SAO_PAULO.ip;
    let run;
    try {
      run = await open("Sao Paulo", "camouwolf", { proxy: viaProxy() });
      await run.page.goto("https://geo-sp.camou.test/where", { timeout: 30_000 });
      const w = await run.page.evaluate(whereAmI);
      assert.equal(w.timezone, SAO_PAULO.timezone, `timezone: ${JSON.stringify(w)}`);
      assert.match(w.language, new RegExp(`^${SAO_PAULO.language}\\b`), `language: ${JSON.stringify(w)}`);
    } finally {
      internet.exit = TOKYO.ip;
      await close(run);
    }
  });

  for (const engine of ENGINES) {
    test(`${engine}: values set by hand win over the proxy's, and "block" refuses the position`, async () => {
      let run;
      try {
        run = await open(`By hand ${engine}`, engine, { proxy: viaProxy(), ...HERE_BY_HAND });
        await run.page.goto(`https://hand-${engine}.camou.test/where`, { timeout: 30_000 });
        const w = await run.page.evaluate(whereAmI);
        assert.equal(w.timezone, "Europe/Paris", `timezone set by hand: ${JSON.stringify(w)}`);
        assert.match(w.language, /^fr\b/, `language set by hand: ${JSON.stringify(w)}`);
        assert.ok(Math.abs(w.geo.latitude - 48.8566) < 0.01 && Math.abs(w.geo.longitude - 2.3522) < 0.01, `position set by hand: ${JSON.stringify(w.geo)}`);
      } finally {
        await close(run);
      }
      try {
        run = await open(`Blocked position ${engine}`, engine, { proxy: viaProxy(), geolocation: { mode: "block", latitude: 0, longitude: 0, accuracy: 0 } });
        await run.page.goto(`https://block-${engine}.camou.test/where`, { timeout: 30_000 });
        const w = await run.page.evaluate(whereAmI);
        assert.ok(w.geo.error === 1 || w.geo.error === "no geolocation", `the position is refused (on a secure page, where it could be given): ${JSON.stringify(w.geo)}`);
        assert.equal(w.timezone, TOKYO.timezone, "the timezone still follows the exit");
      } finally {
        await close(run);
      }
    });
  }
});

describe("per-profile DNS over HTTPS and ad blocker (52)", () => {
  for (const engine of ENGINES) {
    test(`${engine}: names are resolved by the profile's DoH resolver`, async () => {
      let run;
      try {
        const name = `doh-${engine}.camou.test`;
        run = await open(`DoH ${engine}`, engine, {
          ...HERE_BY_HAND,
          proxy: { kind: "none", host: "", port: 0, certificates: [certs.caPem] },
          fingerprintOptions: { doh: `https://127.0.0.1:${doh.port}/dns-query` },
        });
        const q0 = doh.queries.length;
        await run.page.goto(`http://${name}:${web.port}/doh`, { timeout: 30_000 });
        assert.equal(await run.page.textContent("#host"), name, "the page under a name only the DoH resolver knows loaded");
        assert.ok(doh.queries.slice(q0).some((q) => q.name === name), `the resolver was asked for ${name}: ${JSON.stringify(doh.queries.slice(q0))}`);
      } finally {
        await close(run);
      }
    });
  }

  test("a DoH address that is not https:// is refused with a clear message", async () => {
    const p = await app.createProfile({ name: "Bad DoH", engine: "camouwolf", ...HERE_BY_HAND, fingerprintOptions: { doh: "http://127.0.0.1/dns-query" } });
    await assert.rejects(app.launch(p.id), /https:\/\/ URL/, "the launch says the address must be https://");
    assert.equal((await app.profile(p.id)).running, false);
  });

  for (const engine of ENGINES) {
    test(`${engine}: the ad blocker is on by default, and off when the profile says so`, async () => {
      for (const adblock of [true, false]) {
        let run;
        try {
          const host = `ads-${engine}-${adblock ? "on" : "off"}.camou.test`;
          run = await open(`Ads ${engine} ${adblock}`, engine, { ...HERE_BY_HAND, proxy: viaProxy(), fingerprintOptions: adblock ? {} : { adblock: false } });
          // The blocker's lists load with the browser: the page is opened twice, a few seconds apart.
          await run.page.goto(`http://${host}/ads`, { timeout: 30_000 });
          await new Promise((r) => setTimeout(r, 4000));
          const from = web.requests.length;
          await run.page.reload({ timeout: 30_000 });
          await new Promise((r) => setTimeout(r, 3000));
          const got = web.requests.slice(from).filter((r) => r.host === host).map((r) => r.url.split("?")[0]);
          assert.ok(got.includes("/ads"), `the page itself loaded: ${JSON.stringify(got)}`);
          const ads = got.filter((u) => AD_PATHS.includes(u));
          if (adblock) assert.deepEqual(ads, [], `with the blocker on, no ad image was fetched: ${JSON.stringify(got)}`);
          else assert.deepEqual(ads.sort(), [...AD_PATHS].sort(), `with the blocker off, the ad images load: ${JSON.stringify(got)}`);
        } finally {
          await close(run);
        }
      }
    });
  }
});
