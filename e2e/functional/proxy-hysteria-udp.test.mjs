// Hysteria2 links (PLAN group M2) and the UDP part of the proxy check.
//
// The far side runs here, as in proxy-tunnels.test.mjs: Xray itself (the same
// Xray the app downloads, 26.x) is the Hysteria2 server, on three UDP ports of
// 127.0.0.1 (for port hopping), with the test certificate (pinned by the
// link), salamander obfuscation and a user:password login. Its routing plays
// the internet (pages under *.camou.test, a fake ip-api, the HTTPS lookups),
// and its local traffic leaves from 127.0.0.9 (EGRESS). The proxy check's UDP
// test asks a local STUN responder (Settings: proxyCheckStun), which answers
// with the address each request came from. Nothing leaves the machine.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { seedDir, workRoot } from "./harness.mjs";
import { control, installGeoip, startPatientApp } from "./proxy-app.mjs";
import {
  EGRESS,
  FAKE_INTERNET_HOSTS,
  gatherIce,
  makeCerts,
  realAddresses,
  routeTo,
  startFakeInternet,
  startFakeIpApi,
  startProxy,
  startStun,
  startWeb,
  startXrayServer,
} from "./proxy-servers.mjs";

const XRAY = path.join(seedDir, "tools", "xray", "xray");
const ENGINES = ["camoucat", "camouwolf"];

let app;
let dir;
let certs;
let web;
let ipApi;
let internet;
let stun;
let stunLan;
let xray;
const px = {};
const ids = {};

before(async () => {
  assert.ok(fs.existsSync(XRAY), `the seed has ${XRAY} (the Xray the app downloads, which is also the Hysteria2 server here)`);
  dir = fs.mkdtempSync(path.join(workRoot, "proxy-hysteria-"));
  certs = makeCerts(path.join(dir, "certs"), { names: FAKE_INTERNET_HOSTS });
  web = await startWeb();
  ipApi = await startFakeIpApi();
  internet = await startFakeInternet({ certs });
  // The check's STUN server, on loopback; the browsers' one on this machine's LAN address (WebRTC skips loopback STUN).
  stun = await startStun();
  const lan = realAddresses().find((a) => net.isIPv4(a));
  stunLan = await startStun({ host: lan });
  xray = await startXrayServer({ xrayBin: XRAY, dir: path.join(dir, "xray"), web, ipApi, certs, internet: false, lookups: internet, localIps: [lan], hysteria: true });
  const route = routeTo({ web, ipApi, lookups: internet, internet: false });
  px.socksUdp = await startProxy({ name: "socksUdp", kinds: ["socks5"], route, udp: true });
  px.socksTcp = await startProxy({ name: "socksTcp", kinds: ["socks5"], route });
  px.http = await startProxy({ name: "http", kinds: ["http"], route });
  app = await startPatientApp({
    name: "proxy-hysteria",
    env: { NODE_EXTRA_CA_CERTS: certs.caFile },
    settings: { proxyCheckStun: `127.0.0.1:${stun.port}` },
  });
  assert.ok((await installGeoip(app)).installed, "GeoIP database in place");
});

after(async () => {
  await app?.stop();
  for (const s of [web, ipApi, internet, stun, stunLan, ...Object.values(px)]) await s?.close().catch(() => {});
  await xray?.stop().catch(() => {});
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const list = () => app.invoke("proxies_list");
const save = (entry) => app.invoke("proxies_save", { entry: { name: "", kind: "http", host: "", port: 0, username: "", password: "", group: "", tags: [], notes: "", rotateUrl: "", config: "", ...entry } });
const xrayLog = (from = 0) => xray.output().slice(from);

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

describe("Hysteria2 links", () => {
  test("hysteria2:// and hy2:// links import as tunnels, named by the link, and export back unchanged", async () => {
    const res = await app.invoke("proxies_import", { input: { text: `${xray.links.hysteria2}\n${xray.links.hy2hop}`, kind: "http", group: "Hysteria", rotateUrl: "", name: "" } });
    assert.deepEqual([res.added, res.bad], [2, []], `both links import: ${JSON.stringify(res)}`);
    for (const e of await list()) {
      if (e.name === "Local Hysteria2") ids.hy2 = e.id;
      if (e.name === "Local HY2 Hop") ids.hop = e.id;
    }
    assert.ok(ids.hy2 && ids.hop, "both are in the library under the link's name");
    const e = (await list()).find((x) => x.id === ids.hy2);
    assert.deepEqual([e.kind, e.host, e.port, e.group], ["xray", "127.0.0.1", xray.ports.hy2, "Hysteria"], "a tunnel run by Xray, shown by its server");
    const hop = (await list()).find((x) => x.id === ids.hop);
    assert.equal(hop.port, xray.ports.hy2, "a port range is shown by its first port");
    const out = await app.invoke("proxies_export", { ids: [ids.hy2, ids.hop], format: "url" });
    assert.deepEqual(out.split("\n"), [xray.links.hysteria2, xray.links.hy2hop], "export gives the links as they came");
    const again = await app.invoke("proxies_import", { input: { text: xray.links.hysteria2, kind: "http", group: "", rotateUrl: "", name: "" } });
    assert.equal(again.duplicates, 1, "the same link again is a duplicate");
  });

  test("reading a link says what Xray will not do, and refuses what it cannot run", async () => {
    const d = await app.invoke("proxies_describe", { text: "hy2://pw@hy.example.net:443/?insecure=1#Self%20signed" });
    assert.deepEqual([d.kind, d.protocol, d.name, d.host, d.port], ["xray", "hysteria2", "Self signed", "hy.example.net", 443]);
    assert.match(String(d.warnings), /certificate check \(insecure\).*pinSHA256/, `the skipped certificate check is explained: ${JSON.stringify(d.warnings)}`);
    const pinned = await app.invoke("proxies_describe", { text: xray.links.hysteria2 });
    assert.deepEqual(pinned.warnings, [], "with the certificate pinned, insecure=1 needs no word");
    await assert.rejects(app.invoke("proxies_describe", { text: "hysteria2://pw@hy.example.net:443/?obfs=gecko" }), /only salamander/);
    const bad = await app.invoke("proxies_import", { input: { text: "hysteria2://pw@hy.example.net:443/?obfs=salamander", kind: "http", group: "", rotateUrl: "", name: "" } });
    assert.match(String(bad.bad[0]?.error), /obfs-password/, `the import says why: ${JSON.stringify(bad)}`);
  });

  test("a check through Hysteria2 finds the exit, and that UDP goes through it", async () => {
    const from = stun.seen.length;
    const res = await app.invoke("proxies_check", { ids: [ids.hy2, ids.hop], lookup: true });
    assert.equal(res.alive, 2, `both alive: ${JSON.stringify(await list())}`);
    for (const id of [ids.hy2, ids.hop]) {
      const c = (await list()).find((e) => e.id === id).check;
      assert.equal(c.ok, true, `alive through Xray's Hysteria2 (${c.error})`);
      assert.equal(c.ip, "81.2.69.142", "the exit ip-api saw");
      assert.equal(c.udp, true, `UDP goes through the QUIC tunnel: ${c.udpError}`);
      assert.equal(c.udpIp, EGRESS, "the STUN server saw the request come from the Hysteria2 server");
    }
    const seen = stun.seen.slice(from).map((x) => x.address);
    // Only these two tunnels asked the STUN server meanwhile, and the Xray server alone sends from EGRESS here.
    assert.ok(seen.length > 0 && seen.every((a) => a === EGRESS), `every STUN request came out of the tunnel: ${seen}`);
  });

  test("a link whose certificate pin is wrong is dead, and says why", async () => {
    const wrong = xray.links.hysteria2.replace(/pinSHA256=[^&]+/, `pinSHA256=${"ab".repeat(32)}`).replace("#Local%20Hysteria2", "#Wrong%20pin");
    const c = await app.invoke("proxies_check_settings", { proxy: { kind: "xray", host: "", port: 0, username: "", password: "", config: wrong, certificates: [], bypass: [], proxyId: null, rotateGroup: null, rotateLink: false, rotateEveryMin: 0 } });
    assert.equal(c.ok, false);
    assert.match(String(c.error), /pinnedPeerCertSha256|cert/i, `Xray's reason is in the error: ${c.error}`);
    assert.equal(c.udp, null, "nothing said about UDP for a dead proxy");
  });

  for (const engine of ENGINES) {
    test(`${engine}: pages go through a Hysteria2 link`, async () => {
      let run;
      try {
        const mark = xray.output().length;
        run = await open(`Hysteria2 ${engine}`, engine, { proxyId: ids.hy2 });
        const host = `hy2-${engine}.camou.test`;
        await run.page.goto(`http://${host}/hy2`, { timeout: 30_000 });
        assert.equal(await run.page.textContent("#remote"), EGRESS, "the page came out of the Hysteria2 server");
        const lines = xrayLog(mark).split("\n").filter((l) => l.includes(host));
        assert.ok(lines.some((l) => l.includes("[hy2 -> web]")), `the Hysteria2 inbound carried ${host} by name: ${lines.join(" | ") || xrayLog(mark).slice(-600)}`);
        const tz = await run.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
        assert.equal(tz, "Europe/London", "the timezone is the exit's, looked up through the tunnel");
      } finally {
        await close(run);
      }
    });
  }

  test("camouwolf: a port-hopping link works", async () => {
    let run;
    try {
      const mark = xray.output().length;
      run = await open("Hysteria2 hop", "camouwolf", { proxyId: ids.hop });
      await run.page.goto("http://hop.camou.test/hop", { timeout: 30_000 });
      assert.equal(await run.page.textContent("#remote"), EGRESS);
      assert.ok(xrayLog(mark).includes("[hy2 -> web]"), "through the Hysteria2 inbound");
    } finally {
      await close(run);
    }
  });

  test("camouwolf: WebRTC's UDP goes through the Hysteria2 tunnel", async () => {
    let run;
    try {
      run = await open("Hysteria2 webrtc", "camouwolf", { proxyId: ids.hy2 });
      await run.page.goto("http://rtc-hy2.camou.test/rtc", { timeout: 30_000 });
      const from = stunLan.seen.length;
      const ice = await run.page.evaluate(gatherIce, stunLan.url);
      const seen = stunLan.seen.slice(from);
      const mine = new Set(realAddresses());
      assert.deepEqual(seen.filter((x) => mine.has(x.address)), [], "no STUN request went around the tunnel");
      assert.ok(seen.some((x) => x.address === EGRESS), `the STUN server got the requests from the Hysteria2 server (${EGRESS}): ${JSON.stringify(seen)} ${JSON.stringify(ice.candidates)}`);
    } finally {
      await close(run);
    }
  });

  test("camouwolf: a rotation group of Hysteria2 and SOCKS5 moves between them", async () => {
    const socks = await save({ name: "Rotate SOCKS", group: "Hysteria", ...px.socksUdp.settings("socks5") });
    let run;
    try {
      run = await open("Hysteria2 rotate", "camouwolf", { proxyId: ids.hy2, rotateGroup: "Hysteria" });
      const via = async (label) => {
        const host = `${label}.camou.test`;
        const mark = xray.output().length;
        await run.page.goto(`http://${host}/via`, { timeout: 30_000 });
        return { xray: xrayLog(mark).includes(host), socks: px.socksUdp.log.some((x) => x.host === host && x.ok) };
      };
      assert.deepEqual(await via("rot0"), { xray: true, socks: false }, "it starts on the Hysteria2 link");
      // The group is hy2, hop, socks: two changes reach the SOCKS5 proxy.
      await control(app, run.id, "rotate");
      await control(app, run.id, "rotate");
      assert.deepEqual(await via("rot2"), { xray: false, socks: true }, "then the SOCKS5 proxy of the group");
      await control(app, run.id, "rotate");
      assert.deepEqual(await via("rot3"), { xray: true, socks: false }, "and round to Hysteria2 again");
    } finally {
      await close(run);
      await app.invoke("proxies_delete", { ids: [socks.id] });
    }
  });
});

describe("the UDP part of the proxy check", () => {
  test("SOCKS5 with UDP ASSOCIATE carries UDP; without it, or an HTTP proxy, does not", async () => {
    const a = await save({ name: "UDP yes", ...px.socksUdp.settings("socks5") });
    const b = await save({ name: "UDP refused", ...px.socksTcp.settings("socks5") });
    const c = await save({ name: "HTTP", ...px.http.settings("http") });
    const from = stun.seen.length;
    await app.invoke("proxies_check", { ids: [a.id, b.id, c.id], lookup: true });
    const byId = new Map((await list()).map((e) => [e.id, e.check]));
    const ca = byId.get(a.id);
    assert.equal(ca.ok, true, ca.error);
    assert.deepEqual([ca.udp, ca.udpIp, ca.udpError], [true, EGRESS, null], "UDP, leaving from the proxy's address");
    assert.ok(px.socksUdp.log.some((x) => x.cmd === "udp-associate"), "the check asked the proxy for UDP ASSOCIATE");
    assert.ok(px.socksUdp.datagrams.some((d) => d.dir === "out" && d.port === stun.port), "and sent the STUN request through it");
    assert.ok(stun.seen.slice(from).every((x) => x.address === EGRESS), "never from this machine");
    const cb = byId.get(b.id);
    assert.equal(cb.ok, true);
    assert.equal(cb.udp, false);
    assert.match(String(cb.udpError), /UDP/, `why: ${cb.udpError}`);
    const cc = byId.get(c.id);
    assert.equal(cc.ok, true);
    assert.deepEqual([cc.udp, cc.udpIp], [false, null]);
    assert.match(String(cc.udpError), /TCP only/);
    // The results are kept with the proxy, as the rest of the check.
    const kept = JSON.parse(JSON.stringify((await list()).find((e) => e.id === a.id).check));
    assert.equal(kept.udpIp, EGRESS);
    await app.invoke("proxies_delete", { ids: [a.id, b.id, c.id] });
  });

  test("the profile form's own proxy gets the UDP check too", async () => {
    const c = await app.invoke("proxies_check_settings", {
      proxy: { ...px.socksUdp.settings("socks5"), config: "", certificates: [], bypass: [], proxyId: null, rotateGroup: null, rotateLink: false, rotateEveryMin: 0 },
    });
    assert.equal(c.ok, true, c.error);
    assert.deepEqual([c.udp, c.udpIp], [true, EGRESS]);
  });

  test("the local API checks proxies and returns the UDP result", async () => {
    const r = await app.api("POST", "/api/v1/proxies/check", { ids: [ids.hy2] });
    assert.deepEqual([r.total, r.alive], [1, 1], JSON.stringify(r));
    assert.equal(r.items[0].id, ids.hy2);
    assert.deepEqual([r.items[0].check.udp, r.items[0].check.udpIp], [true, EGRESS], "udp and udpIp in the API's answer");
    const listed = await app.api("GET", "/api/v1/proxies");
    assert.equal(listed.items.find((e) => e.id === ids.hy2).check.udp, true, "and in the list the API gives");
    await assert.rejects(app.api("POST", "/api/v1/proxies/check", { ids: "nope" }), /400/);
  });
});
