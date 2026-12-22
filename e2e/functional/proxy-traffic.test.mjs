// Proxies carry a profile's traffic, end to end, with real browsers (PLAN
// group F: 58 proxy types, 61 the local relay, 62 the bypass list).
//
// Everything runs on this machine. The test proxies (proxy-servers.mjs) speak
// HTTP, HTTPS (TLS to the proxy), SOCKS4 and SOCKS5, with and without a login,
// and record every connection. Pages live under *.camou.test, a name only the
// proxies can resolve, and reach the web server from 127.0.0.9: a page that
// shows 127.0.0.9 came through a proxy, and a name in the proxy's log proves the
// browser left DNS to it. The exit-IP lookups the app makes through a proxy
// (api.ipify.org..., ip-api.com) are answered locally with a test CA the app is
// told to trust, so no test traffic reaches the internet. WebRTC is probed with
// a STUN server on this machine's LAN address: a request that reaches it from
// the LAN address went around the proxy; one through a proxy comes from
// 127.0.0.9.
import assert from "node:assert/strict";
import dnsp from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { waitUntil, workRoot } from "./harness.mjs";
import { browserSockets, control, history, installGeoip, listenersOn, pollFor, relayPortsOf, startPatientApp } from "./proxy-app.mjs";
import {
  EGRESS,
  FAKE_INTERNET_HOSTS,
  deadPort,
  gatherIce,
  makeCerts,
  realAddresses,
  routeTo,
  startFakeInternet,
  startFakeIpApi,
  startProxy,
  startStun,
  startWeb,
} from "./proxy-servers.mjs";

const ENGINES = ["camoucat", "camouwolf"];
const LOGIN = { username: "tester", password: "pa:ss@w0rd" };
// id -> how the profile is set up
const KINDS = [
  { id: "http", server: "http", kind: "http", udp: false, label: "an HTTP proxy with a login" },
  { id: "https", server: "https", kind: "https", udp: false, label: "an HTTPS proxy (TLS to the proxy) with a login" },
  { id: "socks4", server: "socks4", kind: "socks4", udp: false, label: "a SOCKS4 proxy" },
  { id: "socks5", server: "socks5", kind: "socks5", udp: true, label: "a SOCKS5 proxy with a login and UDP" },
  { id: "socks5-open", server: "socks5open", kind: "socks5", udp: true, label: "a SOCKS5 proxy without a login" },
];

let app;
let dir;
let certs;
let web;
let ipApi;
let internet;
let stun;
let lan;
let hostName;
const servers = {};

/** The test proxies' log lines for `host` that were let through. */
const carried = (px, host) => px.log.filter((e) => e.host === host && e.ok);
const short = (list) => JSON.stringify(list.map((e) => [e.via, e.cmd, e.host, e.port, e.atyp, e.ok, e.reason ?? null]));
const local = new Set(realAddresses());

before(async () => {
  dir = fs.mkdtempSync(path.join(workRoot, "proxy-traffic-certs-"));
  certs = makeCerts(dir, { names: FAKE_INTERNET_HOSTS });
  lan = realAddresses().find((a) => net.isIPv4(a));
  assert.ok(lan, "this machine needs a non-loopback IPv4 address for the WebRTC checks");
  hostName = os.hostname().toLowerCase();
  const hostIp = (await dnsp.lookup(hostName)).address;
  web = await startWeb(
    {
      // Keeps a request open, so the browser holds a connection while the test looks at its sockets.
      "/hold": (req, res) => {
        const t = setTimeout(() => res.end("held"), 20_000);
        res.on("close", () => clearTimeout(t));
      },
    },
    { extraHosts: hostIp.startsWith("127.") && hostIp !== "127.0.0.1" ? [hostIp] : [], tls: { key: certs.key, cert: certs.cert } },
  );
  ipApi = await startFakeIpApi();
  internet = await startFakeInternet({ certs });
  stun = await startStun({ host: lan });
  const route = routeTo({
    web,
    ipApi,
    lookups: internet,
    internet: false,
    extra: {
      // UDP to the STUN server on the LAN address, through the proxy
      [lan]: (port) => ({ host: lan, port, local: true }),
      // this machine's name: through a proxy it reaches the web server from 127.0.0.9
      [hostName]: (port) => ({ host: "127.0.0.1", port, local: true }),
    },
  });
  servers.http = await startProxy({ name: "http", kinds: ["http"], auth: LOGIN, route });
  servers.https = await startProxy({ name: "https", kinds: ["http"], auth: LOGIN, route, tls: { key: certs.key, cert: certs.cert } });
  servers.socks4 = await startProxy({ name: "socks4", kinds: ["socks4"], auth: { username: "id4", password: "" }, route });
  servers.socks5 = await startProxy({ name: "socks5", kinds: ["socks5"], auth: LOGIN, udp: true, route });
  servers.socks5open = await startProxy({ name: "socks5open", kinds: ["socks5"], udp: true, route });
  // The engine checks HTTPS proxies and the exit-IP services against the test CA.
  app = await startPatientApp({ name: "proxy-traffic", env: { NODE_EXTRA_CA_CERTS: certs.caFile } });
  // A proxied profile takes its timezone and language from the exit IP (63):
  // the database is put in place so no launch waits for a download.
  const geo = await installGeoip(app);
  assert.ok(geo.installed, `GeoIP database in place: ${JSON.stringify(geo)}`);
});

after(async () => {
  await app?.stop();
  for (const s of [web, ipApi, internet, stun, ...Object.values(servers)]) await s?.close().catch(() => {});
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

async function openProfile(name, engine, proxy, extra = {}) {
  const p = await app.createProfile({ name, engine, proxy, ...extra });
  const t0 = Date.now();
  const launched = await app.launch(p.id);
  return { id: p.id, ...launched, openedIn: Date.now() - t0 };
}

async function closeProfile(run) {
  if (!run) return;
  await run.browser.close().catch(() => {});
  await app.stopProfile(run.id).catch(() => {});
}

for (const engine of ENGINES) {
  for (const k of KINDS) {
    describe(`${engine} behind ${k.label} (58)`, () => {
      const px = () => servers[k.server];
      let run;
      const host = (what) => `${what}-${k.id}-${engine}.camou.test`;
      before(async () => {
        px().reset();
        run = await openProfile(`Through ${k.id} ${engine}`, engine, px().settings(k.kind, k.id === "socks5" ? { certificates: [certs.caPem] } : {}));
      });
      after(() => closeProfile(run));

      test("pages, and the names in them, go through the proxy", async () => {
        const h = host("page");
        await run.page.goto(`http://${h}/first`, { timeout: 30_000 });
        assert.equal(await run.page.textContent("#host"), h, "the page that came back is the one asked for");
        assert.equal(await run.page.textContent("#remote"), EGRESS, `the web server saw the page come from ${EGRESS}, the proxy's side; proxy log ${short(px().log)}`);
        const seen = carried(px(), h);
        assert.ok(seen.length > 0, `the ${k.id} proxy carried ${h}; its log: ${short(px().log)}`);
        assert.ok(
          seen.every((e) => e.atyp === "domain"),
          `the proxy was handed the name, not an address the browser looked up itself (remote DNS): ${short(seen)}`,
        );
        const xhr = await run.page.evaluate(async () => (await fetch("/echo?x=1")).json());
        assert.equal(xhr.remote, EGRESS, "a request a script makes goes through the proxy too");
      });

      if (k.id === "socks5") {
        test("an HTTPS page goes through the proxy too, trusting the certificate the profile carries", async () => {
          const h = host("secure");
          await run.page.goto(`https://${h}/tls`, { timeout: 30_000 });
          assert.equal(await run.page.textContent("#remote"), EGRESS, "the HTTPS page came through the proxy");
          assert.ok(carried(px(), h).some((e) => e.port === 443), `the proxy carried ${h}:443: ${short(px().log)}`);
        });

        test("the relay counts the profile's traffic (61)", async () => {
          const before_ = await control(app, run.id, "traffic");
          const h = host("big");
          await run.page.goto(`http://${h}/big`, { timeout: 30_000 });
          const after_ = await pollFor(
            async () => {
              const t = await control(app, run.id, "traffic");
              return t.bytes - before_.bytes >= 300_000 ? t : null;
            },
            "the traffic counters to take in a 300 KB page",
            15_000,
          ).catch(async () => control(app, run.id, "traffic"));
          assert.ok(after_.bytes - before_.bytes >= 300_000, `bytes grew by ${after_.bytes - before_.bytes}, expected at least 300 KB (before ${JSON.stringify(before_)})`);
          assert.ok(after_.requests > before_.requests, `requests counted: ${before_.requests} -> ${after_.requests}`);
          assert.ok(after_.hosts.some((x) => x.host === h), `the page's host is listed: ${JSON.stringify(after_.hosts)}`);
          assert.match(String(after_.proxy?.upstream), new RegExp(`:${px().port}$`), "the traffic view names the profile's proxy");
        });
      }

      test("the browser talks to nothing but its local relay (61)", async () => {
        // A request held open keeps one connection up while the sockets are read.
        await run.page.goto(`http://${host("hold")}/start`, { timeout: 30_000 });
        await run.page.evaluate(() => void fetch("/hold").catch(() => {}));
        const ports = await pollFor(() => {
          const p = relayPortsOf(run.id);
          return p.length ? p : null;
        }, "the browser to hold a connection to its relay", 15_000);
        assert.equal(ports.length, 1, `one relay port per profile, found ${ports}`);
        const { pids, sockets } = browserSockets(run.id);
        assert.ok(pids.length > 0, "found the browser's processes");
        const outside = sockets.filter((s) => s.proto === "tcp" && ["ESTABLISHED", "SYN_SENT"].includes(s.state) && !(s.remote.host === "127.0.0.1" && s.remote.port === ports[0]));
        assert.deepEqual(outside.map((s) => `${s.remote.host}:${s.remote.port}`), [], "no TCP connection of the browser goes anywhere but the relay");
        assert.deepEqual([...new Set(listenersOn(ports[0]))], ["127.0.0.1"], "the relay listens on 127.0.0.1 only");
        if (k.id === "http") {
          // Another program on this machine cannot ride the profile's proxy through the relay.
          const reply = await new Promise((resolve, reject) => {
            const s = net.connect(ports[0], "127.0.0.1", () => s.write(`GET http://${host("other")}/ HTTP/1.1\r\nHost: ${host("other")}\r\n\r\n`));
            let got = "";
            s.on("data", (d) => (got += d));
            s.on("end", () => resolve(got));
            s.on("error", reject);
            setTimeout(() => (s.destroy(), resolve(got)), 5000);
          });
          assert.match(reply, /^HTTP\/1\.1 407/, `the relay asks for its password: ${reply.slice(0, 80)}`);
          assert.equal(carried(px(), host("other")).length, 0, "nothing went out for the request without the password");
        }
      });

      if (k.id === "http" || k.id === "socks5") {
        const rtcNote = engine === "camoucat" ? " (Camoucat: WebRTC is off behind a proxy)" : k.udp ? " (UDP goes through the SOCKS5 relay)" : " (UDP is dropped)";
        test(`WebRTC shows no real address and sends no UDP around the proxy${rtcNote}`, async () => {
          await run.page.goto(`http://${host("rtc")}/rtc`, { timeout: 30_000 });
          const from = stun.seen.length;
          const udpFrom = px().datagrams.length;
          const ice = await run.page.evaluate(gatherIce, stun.url);
          if (engine === "camoucat") {
            // Camoucat 159 sends STUN, TURN and peer UDP straight from this
            // machine whatever its ICE prefs, so the app turns WebRTC off for
            // a proxied Camoucat profile (launch.ts) and the proxy tab says so
            // (en.json proxies.form.catWebrtc).
            assert.match(String(ice.error), /RTCPeerConnection/, `WebRTC is off for a proxied Camoucat profile; the page could gather: ${JSON.stringify(ice.candidates)}`);
            await new Promise((r) => setTimeout(r, 1000));
            assert.deepEqual(stun.seen.slice(from).map((x) => `${x.address}:${x.port}`), [], "and nothing reached the STUN server");
            return;
          }
          assert.equal(ice.error, null, `ICE gathering ran: ${ice.error}`);
          const seen = stun.seen.slice(from);
          const leaked = ice.candidates.filter((c) => c.split(/\s+/).some((w) => local.has(w.toLowerCase())));
          assert.deepEqual(leaked, [], `no ICE candidate shows this machine's own address (${[...local]})`);
          const direct = seen.filter((x) => local.has(x.address));
          assert.deepEqual(
            direct.map((x) => `${x.address}:${x.port}`),
            [],
            `STUN requests reached the STUN server straight from this machine's address, around the ${k.id} proxy; the app says UDP ${k.udp ? "goes through SOCKS5 proxies that relay it" : "is dropped behind an HTTP proxy"} (en.json proxies.form.rotateHint). Candidates: ${JSON.stringify(ice.candidates)}`,
          );
          if (k.udp && engine === "camouwolf") {
            assert.ok(seen.some((x) => x.address === EGRESS), `the STUN server got the requests from the proxy (${EGRESS}); seen ${JSON.stringify(seen)}, proxy datagrams ${JSON.stringify(px().datagrams.slice(udpFrom, udpFrom + 4))}`);
          }
        });
      }
    });
  }
}

describe("each running profile has a relay of its own (61)", () => {
  let a;
  let b;
  after(async () => {
    await closeProfile(a);
    await closeProfile(b);
  });

  test("two profiles open at once get two relay ports, and a relay closes with its profile", async () => {
    [a, b] = await Promise.all([
      openProfile("Relay A", "camoucat", servers.socks5.settings("socks5")),
      openProfile("Relay B", "camouwolf", servers.http.settings("http")),
    ]);
    const portOf = async (run, label) => {
      await run.page.goto(`http://relay-${label}.camou.test/start`, { timeout: 30_000 });
      await run.page.evaluate(() => void fetch("/hold").catch(() => {}));
      return pollFor(() => relayPortsOf(run.id)[0] ?? null, `profile ${label}'s relay connection`, 15_000);
    };
    const pa = await portOf(a, "a");
    const pb = await portOf(b, "b");
    assert.notEqual(pa, pb, "the two profiles use different relay ports");
    assert.deepEqual([...new Set(listenersOn(pa))], ["127.0.0.1"], "relay A listens on 127.0.0.1");
    assert.deepEqual([...new Set(listenersOn(pb))], ["127.0.0.1"], "relay B listens on 127.0.0.1");
    await closeProfile(a);
    a = null;
    await waitUntil(() => listenersOn(pa).length === 0, `relay A's port ${pa} to close`, 15_000);
    assert.deepEqual([...new Set(listenersOn(pb))], ["127.0.0.1"], "relay B stays open while its profile runs");
    await b.page.goto("http://relay-b-after.camou.test/still", { timeout: 30_000 });
    assert.equal(await b.page.textContent("#remote"), EGRESS, "profile B still goes through its proxy");
  });
});

for (const engine of ENGINES) {
  describe(`${engine}: the bypass list (62)`, () => {
    let run;
    const kind = engine === "camoucat" ? "socks5" : "http";
    before(async () => {
      servers[kind].reset();
      run = await openProfile(`Bypass ${engine}`, engine, servers[kind].settings(kind, { bypass: [hostName, "*.direct.camou.test", "only.camou.test"] }));
    });
    after(() => closeProfile(run));

    test("a host on the list is opened directly, not through the proxy", async () => {
      const marker = `/bypassed-${engine}`;
      await run.page.goto(`http://${hostName}:${web.port}${marker}`, { timeout: 30_000 });
      const hit = web.requests.find((r) => r.url === marker);
      assert.ok(hit, "the page was served");
      assert.notEqual(hit.remote, EGRESS, `the listed host came straight from the browser, not from the proxy (${hit.remote})`);
      assert.equal(carried(servers[kind], hostName).length, 0, `the proxy never saw ${hostName}: ${short(servers[kind].log)}`);
    });

    test("other hosts still go through the proxy", async () => {
      await run.page.goto(`http://kept-${engine}.camou.test/kept`, { timeout: 30_000 });
      assert.equal(await run.page.textContent("#remote"), EGRESS, "a host not on the list goes through the proxy");
    });

    test("an entry covers that host, not every name that ends with it", async () => {
      // "only.camou.test" is listed; "notonly.camou.test" is another site and must keep the proxy.
      const h = "notonly.camou.test";
      await run.page.goto(`http://${h}/suffix-${engine}`, { timeout: 20_000 }).catch(() => {});
      assert.ok(
        carried(servers[kind], h).length > 0,
        `${h} was not sent to the proxy although only "only.camou.test" is on the bypass list: a listed name also bypasses every host that merely ends with it, and those sites see this machine's address; proxy log ${short(servers[kind].log)}`,
      );
    });

    test("a *.domain entry covers its subdomains, as the form says", async () => {
      const h = `www.direct.camou.test`;
      // The name resolves nowhere but at the proxy: opened directly, as the list asks, it fails.
      await run.page.goto(`http://${h}/wild-${engine}`, { timeout: 20_000 }).catch(() => {});
      assert.deepEqual(
        servers[kind].log.filter((e) => e.host === h).map((e) => `${e.cmd} ${e.host}:${e.port}`),
        [],
        `"*.direct.camou.test" is on the bypass list (the form: "*.example.com covers its subdomains"), yet ${h} was sent to the proxy`,
      );
    });
  });
}

describe("a proxy that cannot be used stops the launch with a clear reason", () => {
  test("a proxy that does not answer is refused at once, and the history says why", async () => {
    const port = await deadPort();
    const p = await app.createProfile({ name: "Dead proxy", engine: "camouwolf", proxy: { kind: "http", host: "127.0.0.1", port } });
    const t0 = Date.now();
    await assert.rejects(app.launch(p.id), (e) => /proxy_down/.test(e.message) && e.message.includes(`127.0.0.1:${port}`), "the launch is refused as proxy_down, naming the proxy");
    assert.ok(Date.now() - t0 < 15_000, `refused within 15 s (took ${Date.now() - t0} ms)`);
    assert.equal((await app.profile(p.id)).running, false, "the profile is not left running");
    const h = await history(app, p.id);
    assert.ok(h.some((x) => x.kind === "launch_failed" && /proxy_down/.test(JSON.stringify(x.detail))), `history has the failed launch: ${JSON.stringify(h.slice(0, 3))}`);
  });

  for (const engine of ENGINES) {
    test(`${engine}: a wrong proxy password is reported as a login problem`, async () => {
      const p = await app.createProfile({ name: `Wrong password ${engine}`, engine, proxy: servers.http.settings("http", { password: "not-the-password" }) });
      let error = null;
      try {
        const run = await app.launch(p.id);
        await closeProfile({ id: p.id, ...run });
      } catch (e) {
        error = e.message;
      }
      assert.ok(error, "the launch fails: every request would be refused by the proxy");
      assert.match(
        error,
        /407|password|login|credential|auth/i,
        `the reason should say the proxy refused the login (the relay knows: "the proxy refused the login (407)"), the app said: ${error}`,
      );
    });
  }
});
