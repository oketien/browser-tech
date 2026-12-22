import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-relay-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
const relay = await import("../relay.js");
const { fetchVia } = await import("../proxycheck.js");

/* A web server, and fake upstream proxies in front of it. They resolve "web.test" to it. */
let web: http.Server;
let webPort = 0;
const servers: net.Server[] = [];
const seen: string[] = [];

function resolveTest(host: string): string {
  return host === "web.test" ? "127.0.0.1" : host;
}

function listen(server: net.Server): Promise<number> {
  servers.push(server);
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r((server.address() as net.AddressInfo).port)));
}

function socks5(user: string, pass: string): Promise<number> {
  return listen(
    net.createServer((c) => {
      let stage = 0;
      let buf = Buffer.alloc(0);
      c.on("data", function onData(d: Buffer) {
        buf = Buffer.concat([buf, d]);
        if (stage === 0 && buf.length >= 2 + buf[1]) {
          buf = buf.subarray(2 + buf[1]);
          c.write(Buffer.from([5, 2]));
          stage = 1;
        }
        if (stage === 1 && buf.length >= 2 && buf.length >= 3 + buf[1] + buf[2 + buf[1]]) {
          const u = buf.subarray(2, 2 + buf[1]).toString();
          const p = buf.subarray(3 + buf[1], 3 + buf[1] + buf[2 + buf[1]]).toString();
          buf = buf.subarray(3 + buf[1] + buf[2 + buf[1]]);
          const ok = u === user && p === pass;
          c.write(Buffer.from([1, ok ? 0 : 1]));
          if (!ok) return c.end();
          stage = 2;
        }
        if (stage === 2 && buf.length >= 7 && buf[3] === 3 && buf.length >= 7 + buf[4]) {
          const host = buf.subarray(5, 5 + buf[4]).toString();
          const port = buf.readUInt16BE(5 + buf[4]);
          seen.push(`socks5 ${host}:${port}`);
          c.off("data", onData);
          const up = net.connect(port, resolveTest(host), () => {
            c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            c.pipe(up);
            up.pipe(c);
          });
          up.on("error", () => c.destroy());
        }
      });
    }),
  );
}

function socks4(): Promise<number> {
  return listen(
    net.createServer((c) => {
      c.once("data", (d: Buffer) => {
        const port = d.readUInt16BE(2);
        const parts = d.subarray(8).toString("latin1").split("\0");
        const host = parts[1];
        seen.push(`socks4 ${host}:${port}`);
        const up = net.connect(port, resolveTest(host), () => {
          c.write(Buffer.from([0, 90, 0, 0, 0, 0, 0, 0]));
          c.pipe(up);
          up.pipe(c);
        });
        up.on("error", () => c.destroy());
      });
    }),
  );
}

function httpProxy(user: string, pass: string): Promise<number> {
  const auth = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  const server = http.createServer((req, res) => {
    if (req.headers["proxy-authorization"] !== auth) {
      res.writeHead(407).end();
      return;
    }
    const url = new URL(req.url ?? "");
    seen.push(`http GET ${url.host}`);
    const up = http.request({ host: resolveTest(url.hostname), port: url.port, path: url.pathname, headers: { host: url.host } }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.end();
  });
  server.on("connect", (req, c: net.Socket) => {
    if (req.headers["proxy-authorization"] !== auth) {
      c.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const [host, port] = (req.url ?? "").split(":");
    seen.push(`http CONNECT ${host}:${port}`);
    const up = net.connect(Number(port), resolveTest(host), () => {
      c.write("HTTP/1.1 200 OK\r\n\r\n");
      c.pipe(up);
      up.pipe(c);
    });
  });
  return listen(server);
}

before(async () => {
  web = http.createServer((req, res) => res.end(`hello ${req.url}`));
  webPort = await listen(web);
});

after(() => {
  for (const s of servers) s.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A port nothing listens on. */
async function deadPort(): Promise<number> {
  const s = net.createServer();
  const port = await new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as net.AddressInfo).port)));
  await new Promise((r) => s.close(r));
  return port;
}

/** A request the way a browser sends it to the relay. */
function viaRelay(info: { server: string; username: string; password: string }, url: string, mode: "connect" | "absolute", auth = true): Promise<string> {
  const port = Number(new URL(info.server).port);
  const target = new URL(url);
  const login = auth ? `Proxy-Authorization: Basic ${Buffer.from(`${info.username}:${info.password}`).toString("base64")}\r\n` : "";
  return new Promise((resolve, reject) => {
    const c = net.connect(port, "127.0.0.1", () => {
      if (mode === "connect") c.write(`CONNECT ${target.host} HTTP/1.1\r\nHost: ${target.host}\r\n${login}\r\n`);
      else c.write(`GET ${url} HTTP/1.1\r\nHost: ${target.host}\r\n${login}Connection: close\r\n\r\n`);
    });
    let data = "";
    let tunneled = false;
    c.on("data", (d) => {
      data += d.toString();
      if (mode === "connect" && !tunneled && data.includes("\r\n\r\n")) {
        if (!data.startsWith("HTTP/1.1 200")) {
          resolve(data.split("\r\n")[0]);
          c.destroy();
          return;
        }
        tunneled = true;
        data = "";
        c.write(`GET ${target.pathname} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`);
      }
    });
    c.on("end", () => resolve(data));
    c.on("error", reject);
  });
}

/** A request the way Camoucat sends it: SOCKS5 to the relay without a login, the name for the far end. */
function viaRelaySocks(info: { socksServer: string }, url: string): Promise<string> {
  const port = Number(new URL(info.socksServer).port);
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const c = net.connect(port, "127.0.0.1", () => c.write(Buffer.from([5, 1, 0])));
    let stage = 0;
    let buf = Buffer.alloc(0);
    let body = "";
    c.on("data", (d: Buffer) => {
      if (stage === 2) {
        body += d.toString();
        return;
      }
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2) {
        if (buf[1] !== 0) return reject(new Error(`no login-free method (${buf[1]})`));
        buf = buf.subarray(2);
        const name = Buffer.from(target.hostname);
        c.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([Number(target.port) >> 8, Number(target.port) & 255])]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 10) {
        if (buf[1] !== 0) {
          resolve(`SOCKS code ${buf[1]}`);
          c.destroy();
          return;
        }
        stage = 2;
        c.write(`GET ${target.pathname} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`);
      }
    });
    c.on("end", () => resolve(body));
    c.on("error", reject);
  });
}

describe("relay", () => {
  it("tunnels through SOCKS5 with a password, handing over the host name", async () => {
    const port = await socks5("u", "p@ss");
    const r = await relay.start("11111111-1111-4111-8111-111111111111", { kind: "socks5", host: "127.0.0.1", port, username: "u", password: "p@ss" });
    const body = await viaRelay(r, `http://web.test:${webPort}/a`, "connect");
    assert.match(body, /hello \/a/);
    assert.ok(seen.includes(`socks5 web.test:${webPort}`), "the name went to the proxy, not resolved here");
    const st = relay.stats("11111111-1111-4111-8111-111111111111")!;
    assert.ok(st.up > 0 && st.down > 0);
    await relay.stop("11111111-1111-4111-8111-111111111111");
  });

  it("asks for its own login", async () => {
    const port = await socks5("u", "p");
    const r = await relay.start("22222222-2222-4222-8222-222222222222", { kind: "socks5", host: "127.0.0.1", port, username: "u", password: "p" });
    assert.match(await viaRelay(r, `http://web.test:${webPort}/`, "connect", false), /407/);
    await relay.stop("22222222-2222-4222-8222-222222222222");
  });

  it("forwards plain http to an HTTP proxy with its login, and CONNECT too", async () => {
    const port = await httpProxy("hu", "hp");
    const id = "33333333-3333-4333-8333-333333333333";
    const r = await relay.start(id, { kind: "http", host: "127.0.0.1", port, username: "hu", password: "hp" });
    assert.match(await viaRelay(r, `http://web.test:${webPort}/plain`, "absolute"), /hello \/plain/);
    assert.match(await viaRelay(r, `http://web.test:${webPort}/tunnel`, "connect"), /hello \/tunnel/);
    await relay.stop(id);
  });

  it("changes the upstream while it runs (rotation), and SOCKS4a works", async () => {
    const id = "44444444-4444-4444-8444-444444444444";
    const bad = await httpProxy("x", "y");
    const r = await relay.start(id, { kind: "http", host: "127.0.0.1", port: bad, username: "wrong", password: "login" });
    assert.match(await viaRelay(r, `http://web.test:${webPort}/`, "connect"), /502/);
    assert.match(relay.stats(id)!.lastError ?? "", /407/);
    relay.setUpstream(id, { kind: "socks4", host: "127.0.0.1", port: await socks4() });
    assert.match(await viaRelay(r, `http://web.test:${webPort}/s4`, "connect"), /hello \/s4/);
    assert.ok(seen.includes(`socks4 web.test:${webPort}`));
    await relay.stop(id);
  });

  it("fetches through an upstream for the checker", async () => {
    const port = await socks5("u", "p");
    const r = await fetchVia({ kind: "socks5", host: "127.0.0.1", port, username: "u", password: "p" }, `http://web.test:${webPort}/ip`);
    assert.equal(r.status, 200);
    assert.equal(r.body, "hello /ip");
    const hp = await httpProxy("a", "b");
    const r2 = await fetchVia({ kind: "http", host: "127.0.0.1", port: hp, username: "a", password: "b" }, `http://web.test:${webPort}/abs`);
    assert.equal(r2.body, "hello /abs");
  });

  it("knows a refused login from other failures", async () => {
    const id = "55555555-5555-4555-8555-555555555555";
    const hp = await httpProxy("hu", "hp");
    const r = await relay.start(id, { kind: "http", host: "127.0.0.1", port: hp, username: "hu", password: "wrong" });
    assert.match(await viaRelay(r, `http://web.test:${webPort}/`, "connect"), /502/);
    assert.equal(relay.stats(id)!.loginRefused, true, "a 407 from the proxy is a login problem");
    const s5 = await socks5("u", "p");
    relay.setUpstream(id, { kind: "socks5", host: "127.0.0.1", port: s5, username: "u", password: "nope" });
    assert.equal(relay.stats(id)!.loginRefused, false, "a new upstream starts clean");
    assert.match(await viaRelay(r, `http://web.test:${webPort}/`, "connect"), /502/);
    assert.equal(relay.stats(id)!.loginRefused, true, "a SOCKS5 login refused too");
    relay.setUpstream(id, { kind: "socks5", host: "127.0.0.1", port: await deadPort() });
    assert.match(await viaRelay(r, `http://web.test:${webPort}/`, "connect"), /502/);
    assert.equal(relay.stats(id)!.loginRefused, false, "a proxy that does not answer is not a login problem");
    await relay.stop(id);
  });

  it("sends the hosts of its bypass list straight out, and every other through the proxy", async () => {
    const id = "66666666-6666-4666-8666-666666666666";
    const port = await httpProxy("hu", "hp");
    const r = await relay.start(id, { kind: "http", host: "127.0.0.1", port, username: "hu", password: "hp" }, { bypass: ["127.0.0.1", "*.direct.test"] });
    const from = seen.length;
    // 127.0.0.1 is listed: straight to the web server, the proxy never sees it.
    assert.match(await viaRelay(r, `http://127.0.0.1:${webPort}/direct`, "connect"), /hello \/direct/);
    assert.match(await viaRelay(r, `http://127.0.0.1:${webPort}/direct-plain`, "absolute"), /hello \/direct-plain/);
    // web.test is not: through the proxy.
    assert.match(await viaRelay(r, `http://web.test:${webPort}/kept`, "connect"), /hello \/kept/);
    assert.deepEqual(seen.slice(from), [`http CONNECT web.test:${webPort}`]);
    await relay.stop(id);
  });

  it("applies the bypass list for a browser that speaks SOCKS5 to it (Camoucat), one host after another", async () => {
    const id = "77777777-7777-4777-8777-777777777777";
    const port = await socks5("u", "p");
    const r = await relay.start(id, { kind: "socks5", host: "127.0.0.1", port, username: "u", password: "p" }, { socksNoAuth: true, bypass: ["127.0.0.1", "*.direct.test", "only.test"] });
    const from = seen.length;
    assert.match(await viaRelaySocks(r, `http://127.0.0.1:${webPort}/listed`), /hello \/listed/);
    // A host not on the list, right after a listed one: through the proxy, and it loads.
    assert.match(await viaRelaySocks(r, `http://web.test:${webPort}/kept`), /hello \/kept/);
    assert.match(await viaRelaySocks(r, `http://127.0.0.1:${webPort}/listed-again`), /hello \/listed-again/);
    assert.match(await viaRelaySocks(r, `http://web.test:${webPort}/kept-again`), /hello \/kept-again/);
    assert.deepEqual(seen.slice(from), [`socks5 web.test:${webPort}`, `socks5 web.test:${webPort}`], "only the host not on the list went to the proxy");
    assert.equal(relay.stats(id)!.failures, 0);
    await relay.stop(id);
  });

  it("closes the far end of a connection the browser left while it was being reached", async () => {
    const id = "88888888-8888-4888-8888-888888888888";
    // A proxy that answers a CONNECT only after 300 ms, and counts its open connections.
    const open = new Set<net.Socket>();
    const slow = await listen(
      net.createServer((c) => {
        open.add(c);
        c.on("close", () => open.delete(c));
        c.on("error", () => c.destroy());
        c.once("data", () => {
          c.write(Buffer.from([5, 0]));
          c.once("data", () => setTimeout(() => !c.destroyed && c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])), 300));
        });
      }),
    );
    const r = await relay.start(id, { kind: "socks5", host: "127.0.0.1", port: slow }, { socksNoAuth: true });
    const port = Number(new URL(r.socksServer).port);
    // Firefox does this when a connection is slow: it opens a second one and drops the one it does not need.
    const c = net.connect(port, "127.0.0.1", () => c.write(Buffer.from([5, 1, 0])));
    c.once("data", () => {
      const name = Buffer.from("web.test");
      c.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([0, 80])]));
      setTimeout(() => c.resetAndDestroy(), 50);
    });
    await new Promise((res) => setTimeout(res, 800));
    assert.equal(open.size, 0, "the relay closed its connection to the proxy");
    assert.equal(relay.stats(id)!.open, 0, "and keeps no socket for it");
    await relay.stop(id);
  });

  it("reads a bypass list as Chromium does", () => {
    const m = relay.bypassMatcher(["only.example.com", "*.wild.example", ".dot.example", "10.0.0.5", "[::1]", "port.example:8080", "2001:db8::1", "a*c.example"]);
    assert.equal(m("only.example.com", 443), true);
    assert.equal(m("ONLY.example.com.", 80), true, "case and a final dot do not matter");
    assert.equal(m("notonly.example.com", 443), false, "an entry is that host, not every name that ends with it");
    assert.equal(m("www.only.example.com", 443), false);
    assert.equal(m("www.wild.example", 443), true, "*.domain covers its subdomains");
    assert.equal(m("a.b.wild.example", 443), true);
    assert.equal(m("wild.example", 443), false, "but not the domain itself");
    assert.equal(m("xwild.example", 443), false);
    assert.equal(m("www.dot.example", 443), true, ".domain is *.domain");
    assert.equal(m("10.0.0.5", 80), true);
    assert.equal(m("10.0.0.50", 80), false);
    assert.equal(m("::1", 80), true);
    assert.equal(m("[::1]", 80), true);
    assert.equal(m("2001:db8::1", 443), true, "a bare IPv6 address has no port");
    assert.equal(m("port.example", 8080), true);
    assert.equal(m("port.example", 443), false, "an entry with a port covers that port only");
    assert.equal(m("abc.example", 80), true);
    assert.equal(m("abd.example", 80), false);
    assert.equal(relay.bypassMatcher(["*", ""])("anything.example", 80), false, "a lone * does not turn the proxy off");
  });

  it("refuses broken proxy settings", () => {
    assert.equal(relay.upstreamOf({ kind: "socks5", host: "h", port: 70000 }), null);
    assert.equal(relay.upstreamOf({ kind: "ftp", host: "h", port: 21 }), null);
    assert.deepEqual(relay.upstreamOf({ kind: "SOCKS5", host: "[::1]", port: "1080" }), { kind: "socks5", host: "::1", port: 1080, username: "", password: "" });
  });
});
