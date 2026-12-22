// The GeoIP database (PLAN B, item 17): status, download and update, look-ups,
// and launches that take their time zone and language from an IP.
//
// The engine reaches the internet through browsers-net.mjs: the database
// comes from GitHub as in real use (kept between runs when
// BROWSERS_ASSET_CACHE is set), and "what is my IP" through a profile's proxy
// answers with an address the test picks, so a launch can be placed in Tokyo
// or Berlin from here. The seed has no GeoIP data.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { waitUntil, webServer } from "./harness.mjs";
import { fakeNet } from "./browsers-net.mjs";
import { EventLog, openPage, pageText, recordToasts, toasts, startAppRetry } from "./browsers-util.mjs";

const DE = "88.198.0.1"; // Hetzner, Germany
const JP = "133.242.0.1"; // Sakura Internet, Japan
const GEOIP_ZIP = "/daijro/geoip-all-in-one/releases/latest/download/geoip-aio-all.mmdb.zip";

let net;
let web;
let app;
let ev;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  net = await fakeNet();
  web = await webServer();
  app = await startAppRetry({ name: "browsers-geoip", env: net.env, settings: { language: "en" } });
  ev = await new EventLog(app).start(["engine://event", "profiles://notice"]);
  await recordToasts(app);
});

after(async () => {
  await app?.stop();
  await net?.close();
  await web?.close();
});

const status = () => app.engine("geoip.status");

/** Open a profile, read where the page thinks it is, close it. */
async function placeOf(profile) {
  const fromEvents = await ev.mark();
  const { browser, page } = await app.launch(profile.id);
  let seen;
  try {
    await page.goto(`${web.url}/where`);
    seen = await page.evaluate(() => ({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone, lang: navigator.language }));
  } finally {
    await browser.close().catch(() => {});
  }
  await app.stopProfile(profile.id);
  await ev.poll();
  const notices = ev.all.slice(fromEvents).filter((e) => e.event === "profiles://notice" && e.payload.id === profile.id).map((e) => e.payload.kind);
  // The history lists the newest entry first.
  const opened = (await app.invoke("profiles_history", { id: profile.id })).find((h) => h.kind === "opened");
  return { ...seen, notices, opened: opened?.detail };
}

function proxied(name, engine) {
  return app.createProfile({ name, engine, proxy: { kind: "http", host: "127.0.0.1", port: net.port } });
}

describe("before the database is downloaded", { timeout: 600_000 }, () => {
  it("reports it missing and refuses look-ups with a clear message", async () => {
    const src = await app.engine("geoip.sources");
    assert.equal(src.active, src.defaultName);
    assert.ok(src.sources.some((s) => s.name === src.defaultName && !s.deprecated), JSON.stringify(src));
    const s = await status();
    assert.equal(s.installed, false);
    assert.equal(s.needsUpdate, true);
    assert.equal(s.source, src.defaultName);
    await assert.rejects(app.engine("geoip.lookup", { ip: JP }), /the GeoIP database is not downloaded yet/);
  });

  it("a profile without a proxy opens on this computer's settings and the window says why", async () => {
    const p = await app.createProfile({ name: "No GeoIP, no proxy", engine: "camouwolf" });
    const fromToasts = (await toasts(app)).length;
    const got = await placeOf(p);
    assert.equal(got.opened?.geoip, false, JSON.stringify(got));
    assert.ok(got.notices.includes("geoip_missing"), `a geoip_missing notice: ${JSON.stringify(got.notices)}`);
    await waitUntil(async () => (await toasts(app)).slice(fromToasts).some((t) => t.text.startsWith("The GeoIP database is not downloaded")), "the GeoIP toast", 15_000);
    assert.equal((await status()).installed, false, "nothing downloaded by this launch");
  });

  it("a Camoucat profile behind a proxy: the window's 'GeoIP missing' notice matches what the launch did", async () => {
    net.fakeIp = DE;
    const from = net.requests.length;
    const p = await proxied("No GeoIP, behind a proxy", "camoucat");
    const got = await placeOf(p);
    const fetched = net.seen("github.com", /geoip-aio-all\.mmdb\.zip/, from).length > 0;
    const placedByIp = got.tz === "Europe/Berlin";
    const told = got.notices.includes("geoip_missing");
    assert.ok(
      !(told && placedByIp),
      `the launch downloaded the GeoIP database itself (${fetched}) and placed the profile at the proxy's IP (${got.tz}, ${got.lang}), ` +
        `yet the app recorded geoip=${got.opened?.geoip} and told the user the database is missing and the time zone follows this computer`,
    );
  });
});

describe("downloading and updating it", { timeout: 600_000 }, () => {
  before(async () => {
    // Start from no database, whatever the launch above did.
    const s = await status();
    if (s.installed) fs.rmSync(s.path);
  });

  it("downloads it with progress and reports its size, build date and source", async () => {
    const from = await ev.mark();
    const t0 = Date.now();
    const r = await app.engine("geoip.update", {});
    const secs = (Date.now() - t0) / 1000;
    assert.equal(r.updated, true);
    assert.equal(r.status.installed, true);
    assert.ok(r.status.size > 20 * 1024 * 1024, `a real database (${r.status.size} bytes)`);
    assert.ok(r.status.buildDate && Date.now() - Date.parse(r.status.buildDate) < 40 * 86400_000, `recent build: ${r.status.buildDate}`);
    assert.equal(r.status.needsUpdate, false);
    await ev.poll();
    const jobs = ev.all.slice(from).map((e) => e.payload).filter((p) => p?.type === "geoip-job");
    assert.equal(jobs[0]?.phase, "download");
    assert.ok(jobs.some((p) => p.phase === "download" && p.total > 0 && p.downloaded > 0) || secs < 2, "download progress with a total");
    assert.equal(jobs.at(-1)?.phase, "done");
    console.log(`GeoIP: ${(r.status.size / 1048576).toFixed(1)} MB database in ${secs.toFixed(1)} s`);
  });

  it("does not download again while it is fresh, and does when forced", async () => {
    const before = await status();
    const lazy = await app.engine("geoip.update", {});
    assert.equal(lazy.updated, false);
    const from = net.requests.length;
    await sleep(1100);
    const forced = await app.engine("geoip.update", { force: true });
    assert.equal(forced.updated, true);
    assert.ok(net.seen("github.com", /geoip-aio-all/, from).length >= 1, "fetched again");
    assert.ok(Date.parse(forced.status.checkedAt) > Date.parse(before.checkedAt), "checked time moves");
  });

  it("refuses a second update while one runs", async () => {
    const off = net.route("slow geoip", "github.com", (u) => u.pathname === GEOIP_ZIP, (_req, res) =>
      new Promise((resolve) => {
        res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": 4 * 1024 * 1024 });
        res.write(Buffer.alloc(64 * 1024));
        setTimeout(() => {
          res.destroy();
          resolve({ status: 200 });
        }, 3000);
      }),
    );
    try {
      const first = app.engine("geoip.update", { force: true }).then(
        () => "ok",
        (e) => e.message,
      );
      await sleep(500);
      await assert.rejects(app.engine("geoip.update", { force: true }), /already updating/);
      assert.match(await first, /GeoIP update failed/);
    } finally {
      off();
    }
  });

  it("keeps the working database when a download fails or is not a zip", async () => {
    const before = await status();
    let off = net.route("geoip 502", "github.com", (u) => u.pathname === GEOIP_ZIP, (_req, res) => {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("bad gateway");
      return { status: 502 };
    });
    try {
      await assert.rejects(app.engine("geoip.update", { force: true }), /GeoIP update failed: .*502/);
    } finally {
      off();
    }
    off = net.route("geoip junk", "github.com", (u) => u.pathname === GEOIP_ZIP, (_req, res) => {
      const junk = Buffer.alloc(300_000, 7);
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": junk.length });
      res.end(junk);
      return { status: 200 };
    });
    try {
      await assert.rejects(app.engine("geoip.update", { force: true }), /GeoIP update failed/);
    } finally {
      off();
    }
    const after = await status();
    assert.equal(after.installed, true);
    assert.equal(after.size, before.size, "the database is untouched");
    assert.equal((await app.engine("geoip.lookup", { ip: JP })).timezone, "Asia/Tokyo", "and still answers");
  });

  it("looks up where an IP is", async () => {
    const jp = await app.engine("geoip.lookup", { ip: JP });
    assert.deepEqual([jp.region, jp.timezone, jp.language], ["JP", "Asia/Tokyo", "ja"]);
    const de = await app.engine("geoip.lookup", { ip: DE });
    assert.deepEqual([de.region, de.timezone], ["DE", "Europe/Berlin"]);
    const us = await app.engine("geoip.lookup", { ip: "8.8.8.8" });
    assert.equal(us.region, "US");
    assert.match(us.timezone, /^America\//);
    await assert.rejects(app.engine("geoip.lookup", { ip: "999.1.1.1" }), /Invalid IP/i);
  });

  it("the Browsers page shows the database and looks an IP up", async () => {
    await openPage(app, "Browsers");
    await waitUntil(async () => /GeoIP AIO by daijro · [\d.]+ MB · built/.test(await pageText(app)), "the GeoIP status line", 20_000);
    const typed = await app.session.run(
      `const i = [...document.querySelectorAll("input")].find((x) => x.placeholder === "An IP, or empty for this machine's");
       if (!i) return false;
       const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
       set.call(i, arguments[0]);
       i.dispatchEvent(new Event("input", { bubbles: true }));
       return true;`,
      JP,
    );
    assert.ok(typed, "the IP field");
    await (await app.session.button("Look up")).click();
    await waitUntil(async () => /Asia\/Tokyo/.test(await pageText(app)), "Asia/Tokyo on the page", 20_000);
  });
});

describe("launches take time zone and language from the IP", { timeout: 900_000 }, () => {
  for (const engine of ["camoucat", "camouwolf"]) {
    it(`a ${engine} profile behind a proxy is placed where the proxy's IP is`, async () => {
      net.fakeIp = JP;
      const p = await proxied(`GeoIP ${engine} JP`, engine);
      const got = await placeOf(p);
      assert.equal(got.tz, "Asia/Tokyo", JSON.stringify(got));
      assert.match(got.lang, /^ja/, JSON.stringify(got));
      assert.equal(got.opened?.geoip, true);
      assert.ok(!got.notices.includes("geoip_missing"), "no 'GeoIP missing' notice");
      // Another exit, another place.
      net.fakeIp = DE;
      const again = await placeOf(p);
      assert.equal(again.tz, "Europe/Berlin", JSON.stringify(again));
      assert.match(again.lang, /-DE$|^de/, JSON.stringify(again));
    });
  }

  it("a profile without a proxy is placed where this computer's public IP is", async () => {
    net.fakeIp = null;
    const here = await app.engine("geoip.lookup", {});
    const p = await app.createProfile({ name: "GeoIP no proxy", engine: "camoucat" });
    const got = await placeOf(p);
    assert.equal(got.opened?.geoip, true);
    assert.equal(got.tz, here.timezone, `the page's time zone is the public IP's (${here.ip}): ${JSON.stringify(got)}`);
  });

  it("a time zone set by hand wins over the IP", async () => {
    net.fakeIp = JP;
    const p = await app.createProfile({
      name: "Manual zone",
      engine: "camoucat",
      proxy: { kind: "http", host: "127.0.0.1", port: net.port },
      timezone: { mode: "manual", value: "America/Sao_Paulo" },
    });
    const got = await placeOf(p);
    assert.equal(got.tz, "America/Sao_Paulo", JSON.stringify(got));
  });
});
