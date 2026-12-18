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

  it("refuses broken proxy settings", () => {
    assert.equal(relay.upstreamOf({ kind: "socks5", host: "h", port: 70000 }), null);
    assert.equal(relay.upstreamOf({ kind: "ftp", host: "h", port: 21 }), null);
    assert.deepEqual(relay.upstreamOf({ kind: "SOCKS5", host: "[::1]", port: "1080" }), { kind: "socks5", host: "::1", port: 1080, username: "", password: "" });
  });
});
