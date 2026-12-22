// V2Ray-family links and VPN configs as a profile's proxy (PLAN group F: 59
// VMess/VLESS/Trojan/Shadowsocks through Xray, 60 WireGuard and AmneziaWG).
//
// The far side runs here: an Xray server (the same Xray the app downloads)
// with a VMess (TCP), VLESS (WebSocket), Trojan (TLS, certificate pinned by
// the link) and Shadowsocks inbound, plus a WireGuard inbound; its routing
// plays the internet (pages under *.camou.test, a fake ip-api and the HTTPS
// lookups, a DNS server inside the WireGuard tunnel) and its local traffic
// leaves from 127.0.0.9. AmneziaWG has a wireproxy-awg peer as the server, with
// the web server inside the tunnel at 10.77.0.1. No root is needed for any of it.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { seedDir, workRoot } from "./harness.mjs";
import { installGeoip, startPatientApp } from "./proxy-app.mjs";
import {
  EGRESS,
  FAKE_INTERNET_HOSTS,
  gatherIce,
  makeCerts,
  realAddresses,
  startAwgServer,
  startDns,
  startFakeInternet,
  startFakeIpApi,
  startStun,
  startWeb,
  startXrayServer,
  tunnelDnsAnswer,
} from "./proxy-servers.mjs";

const XRAY = path.join(seedDir, "tools", "xray", "xray");
const WIREPROXY = path.join(seedDir, "tools", "wireproxy", "wireproxy");
const ENGINES = ["camoucat", "camouwolf"];
// link name -> the Xray inbound tag that must carry it
const LINKS = [
  ["vmess", "Local VMess"],
  ["vless", "Local VLESS"],
  ["trojan", "Local Trojan"],
  ["ss", "Local SS"],
];

let app;
let dir;
let certs;
let web;
let ipApi;
let internet;
let dns;
let stun;
let xray;
let awg;
const ids = {};

before(async () => {
  for (const bin of [XRAY, WIREPROXY]) assert.ok(fs.existsSync(bin), `the seed has ${bin} (the tools the app downloads)`);
  dir = fs.mkdtempSync(path.join(workRoot, "proxy-tunnels-"));
  certs = makeCerts(path.join(dir, "certs"), { names: FAKE_INTERNET_HOSTS });
  web = await startWeb();
  ipApi = await startFakeIpApi();
  internet = await startFakeInternet({ certs });
  dns = await startDns(tunnelDnsAnswer);
  const lan = realAddresses().find((a) => net.isIPv4(a));
  stun = await startStun({ host: lan });
  xray = await startXrayServer({ xrayBin: XRAY, dir: path.join(dir, "xray"), web, ipApi, dns, certs, internet: false, lookups: internet, localIps: [lan] });
  awg = await startAwgServer({ wireproxyBin: WIREPROXY, xrayBin: XRAY, dir: path.join(dir, "awg"), web });
  app = await startPatientApp({ name: "proxy-tunnels", env: { NODE_EXTRA_CA_CERTS: certs.caFile } });
  // Profiles take their timezone from the exit (81.2.69.142, through the tunnel).
  assert.ok((await installGeoip(app)).installed, "GeoIP database in place");
  // The links go in through the importer, as a user pastes them.
  const res = await app.invoke("proxies_import", { input: { text: LINKS.map(([k]) => xray.links[k]).join("\n"), kind: "http", group: "Tunnels", rotateUrl: "", name: "" } });
  assert.deepEqual([res.added, res.bad], [LINKS.length, []], `the ${LINKS.length} links import: ${JSON.stringify(res)}`);
  for (const e of await app.invoke("proxies_list")) {
    const k = LINKS.find(([, name]) => name === e.name)?.[0];
    if (k) ids[k] = e.id;
  }
  assert.equal(Object.keys(ids).length, LINKS.length, "every link is in the library under its name");
});

after(async () => {
  await app?.stop();
  for (const s of [web, ipApi, internet, dns, stun]) await s?.close().catch(() => {});
  await xray?.stop().catch(() => {});
  await awg?.stop().catch(() => {});
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

async function open(name, engine, proxy, extra = {}) {
  const p = await app.createProfile({ name, engine, proxy, ...extra });
  const run = await app.launch(p.id);
  return { id: p.id, ...run };
}
async function close(run) {
  if (!run) return;
  await run.browser.close().catch(() => {});
  await app.stopProfile(run.id).catch(() => {});
}
/** Xray's access log lines since `from`. */
const xrayLog = (from = 0) => xray.output().slice(from);

describe("V2Ray-family links run through Xray (59)", () => {
  test("a check through each link finds the exit", async () => {
    const res = await app.invoke("proxies_check", { ids: Object.values(ids), lookup: true });
    const list = await app.invoke("proxies_list");
    for (const [k, id] of Object.entries(ids)) {
      const c = list.find((e) => e.id === id)?.check;
      assert.equal(c?.ok, true, `${k}: alive through Xray (${c?.error})`);
      assert.equal(c.ip, "81.2.69.142", `${k}: the exit ip-api saw`);
    }
    assert.equal(res.alive, LINKS.length);
  });

  for (const engine of ENGINES) {
    for (const [k] of LINKS) {
      test(`${engine}: pages go through a ${k} link`, async () => {
        let run;
        try {
          const mark = xray.output().length;
          run = await open(`${k} ${engine}`, engine, { proxyId: ids[k] });
          const host = `tun-${k}-${engine}.camou.test`;
          await run.page.goto(`http://${host}/tunnel`, { timeout: 30_000 });
          assert.equal(await run.page.textContent("#remote"), EGRESS, "the page came out of the Xray server");
          const lines = xrayLog(mark).split("\n").filter((l) => l.includes(host));
          assert.ok(lines.some((l) => l.includes(`[${k} -> web]`)), `the ${k} inbound carried ${host} by name: ${lines.join(" | ") || xrayLog(mark).slice(-600)}`);
          const tz = await run.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
          assert.equal(tz, "Europe/London", "the timezone is the tunnel exit's, looked up through the tunnel");
        } finally {
          await close(run);
        }
      });
    }
  }

  test("camouwolf: WebRTC's UDP goes through the tunnel (the link form says it does)", async () => {
    let run;
    try {
      run = await open("vmess webrtc", "camouwolf", { proxyId: ids.vmess });
      await run.page.goto("http://rtc-vmess.camou.test/rtc", { timeout: 30_000 });
      const from = stun.seen.length;
      const ice = await run.page.evaluate(gatherIce, stun.url);
      const seen = stun.seen.slice(from);
      const mine = new Set(realAddresses());
      assert.deepEqual(seen.filter((x) => mine.has(x.address)), [], "no STUN request went around the tunnel");
      assert.ok(seen.some((x) => x.address === EGRESS), `the STUN server got the requests from the Xray server (${EGRESS}): ${JSON.stringify(seen)} ${JSON.stringify(ice.candidates)}`);
    } finally {
      await close(run);
    }
  });
});

describe("VPN configs (60)", () => {
  for (const engine of ENGINES) {
    test(`${engine}: pages go through a WireGuard config, names resolved inside the tunnel`, async () => {
      let run;
      try {
        const mark = xray.output().length;
        const q0 = dns.queries.length;
        run = await open(`WireGuard ${engine}`, engine, { kind: "wireguard", config: xray.wireguard });
        const host = `wg-${engine}.camou.test`;
        await run.page.goto(`http://${host}/wg`, { timeout: 30_000 });
        assert.equal(await run.page.textContent("#remote"), EGRESS, "the page came out of the WireGuard server");
        assert.ok(xrayLog(mark).includes("[wg -> web]"), `the WireGuard inbound carried it: ${xrayLog(mark).slice(-600)}`);
        const asked = dns.queries.slice(q0).filter((q) => q.name === host);
        assert.ok(asked.length > 0, `the name was resolved by the DNS server of the config, through the tunnel: ${JSON.stringify(dns.queries.slice(q0))}`);
        assert.ok(asked.every((q) => q.from === EGRESS), "the DNS questions came out of the tunnel, not from this machine");
      } finally {
        await close(run);
      }
    });
  }

  for (const engine of ENGINES) {
    test(`${engine}: pages go through an AmneziaWG config (wireproxy-awg)`, async () => {
      let run;
      try {
        const mark = awg.output().length;
        // The test's AmneziaWG server reaches nothing but its web server (as a
        // VPN into an office network does), so the place is set by hand and
        // there is nothing to look up through it.
        try {
          run = await open(`AmneziaWG ${engine}`, engine, { kind: "amneziawg", config: awg.config }, {
            timezone: { mode: "manual", value: "Europe/Berlin" },
            locale: { mode: "manual", value: "de-DE" },
            geolocation: { mode: "manual", latitude: 52.52, longitude: 13.405, accuracy: 50 },
          });
        } catch (e) {
          assert.fail(`the profile did not open: with timezone, language and position all set by hand there is no need to look up the exit IP, yet the launch looked it up through the tunnel and failed: ${e.message}`);
        }
        const marker = `/awg-${engine}`;
        await run.page.goto(`http://${awg.address}${marker}`, { timeout: 30_000 });
        assert.equal(await run.page.textContent("#path"), marker, `the page at ${awg.address}, an address only inside the tunnel, loaded`);
        assert.ok(web.requests.some((r) => r.url === marker), "the web server behind the AmneziaWG peer served it");
        const out = awg.output().slice(mark);
        assert.match(out, /Received handshake initiation/, "the AmneziaWG peer saw a handshake");
        assert.match(awg.output(), /unknown type/, "the junk packets AmneziaWG sends before its handshake (Jc) arrived: the obfuscation is in use");
      } finally {
        await close(run);
      }
    });
  }

  test("camouwolf: behind AmneziaWG, which carries no UDP, WebRTC acts as behind a firewall", async () => {
    let run;
    try {
      run = await open("AmneziaWG webrtc", "camouwolf", { kind: "amneziawg", config: awg.config }, {
        timezone: { mode: "manual", value: "Europe/Berlin" },
        locale: { mode: "manual", value: "de-DE" },
        geolocation: { mode: "manual", latitude: 52.52, longitude: 13.405, accuracy: 50 },
      });
      await run.page.goto(`http://${awg.address}/rtc`, { timeout: 30_000 });
      const from = stun.seen.length;
      await run.page.evaluate(gatherIce, stun.url);
      assert.deepEqual(stun.seen.slice(from), [], "no STUN request left at all");
    } finally {
      await close(run);
    }
  });
});
