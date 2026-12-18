import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-udp-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
const relay = await import("../relay.js");

/* A UDP echo server, a web server, and a SOCKS5 proxy (no login) that relays both. */
const closers: (() => void)[] = [];
let echoPort = 0;
let webPort = 0;
let socksPort = 0;
const udpSeen: string[] = [];

function header(host: string, port: number): Buffer {
  return Buffer.from([0, 0, 0, 1, ...host.split(".").map(Number), port >> 8, port & 255]);
}

before(async () => {
  const echo = dgram.createSocket("udp4");
  echo.on("message", (m, from) => echo.send(Buffer.concat([Buffer.from("echo:"), m]), from.port, from.address));
  await new Promise<void>((r) => echo.bind(0, "127.0.0.1", () => r()));
  echoPort = echo.address().port;
  closers.push(() => echo.close());

  const web = http.createServer((req, res) => res.end(`hello ${req.url}`));
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", () => r()));
  webPort = (web.address() as net.AddressInfo).port;
  closers.push(() => web.close());

  const proxy = net.createServer((c) => {
    let buf = Buffer.alloc(0);
    let stage = 0;
    c.on("data", function onData(d: Buffer) {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2 + buf[1]) {
        buf = buf.subarray(2 + buf[1]);
        c.write(Buffer.from([5, 0]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 10) {
        const cmd = buf[1];
        const port = buf.readUInt16BE(8);
        c.off("data", onData);
        if (cmd === 1) {
          const up = net.connect(port, "127.0.0.1", () => {
            c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            c.pipe(up);
            up.pipe(c);
          });
          return;
        }
        // UDP ASSOCIATE, answered as a proxy behind NAT would: an address of its own network.
        const u = dgram.createSocket("udp4");
        u.bind(0, "127.0.0.1", () => {
          const p = u.address().port;
          c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, p >> 8, p & 255]));
        });
        let client: { port: number; address: string } | null = null;
        // Answers come back addressed as they were asked, by name or by address (as Xray does).
        let asked: Buffer = header("127.0.0.1", echoPort);
        u.on("message", (m, from) => {
          if (from.port === echoPort) {
            if (client) u.send(Buffer.concat([asked, m]), client.port, client.address);
            return;
          }
          client = from;
          const byName = m[3] === 3;
          const end = byName ? 5 + m[4] : 8;
          const host = byName ? m.subarray(5, end).toString() : m.subarray(4, 8).join(".");
          asked = Buffer.from(m.subarray(0, end + 2));
          udpSeen.push(`${host}:${m.readUInt16BE(end)}`);
          u.send(m.subarray(end + 2), m.readUInt16BE(end), host === "echo.test" ? "127.0.0.1" : host);
        });
        c.on("close", () => u.close());
      }
    });
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
  socksPort = (proxy.address() as net.AddressInfo).port;
  closers.push(() => proxy.close());
});

after(() => {
  for (const c of closers) c();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function read(c: net.Socket, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const on = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= n) {
        c.off("data", on);
        resolve(buf);
      }
    };
    c.on("data", on);
    c.once("error", reject);
    c.once("close", () => resolve(buf));
  });
}

/** A browser's SOCKS5 handshake with the relay; returns the reply to the command. */
async function hello(port: number, cmd: number, login: [string, string] | null, dstPort = 0): Promise<{ c: net.Socket; reply: Buffer }> {
  const c = net.connect(port, "127.0.0.1");
  await new Promise((r) => c.once("connect", r));
  c.write(Buffer.from(login ? [5, 1, 2] : [5, 1, 0]));
  const m = await read(c, 2);
  if (m[1] === 0xff) return { c, reply: m };
  if (login) {
    const [u, p] = login.map((x) => Buffer.from(x));
    c.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
    const a = await read(c, 2);
    if (a[1] !== 0) return { c, reply: a };
  }
  c.write(Buffer.from([5, cmd, 0, 1, 127, 0, 0, 1, dstPort >> 8, dstPort & 255]));
  return { c, reply: await read(c, 10) };
}

describe("relay as SOCKS5", { timeout: 20_000 }, () => {
  const id = "55555555-5555-4555-8555-555555555555";

  it("relays the browser's UDP to the upstream's relay and back, counting it", async () => {
    const r = await relay.start(id, { kind: "socks5", host: "127.0.0.1", port: socksPort });
    const port = Number(new URL(r.socksServer).port);
    const { c, reply } = await hello(port, 3, [r.username, r.password]);
    assert.equal(reply[1], 0, "UDP ASSOCIATE accepted");
    const udpPort = reply.readUInt16BE(8);
    const s = dgram.createSocket("udp4");
    const got = new Promise<Buffer>((res) => s.once("message", res));
    s.send(Buffer.concat([header("127.0.0.1", echoPort), Buffer.from("ping")]), udpPort, "127.0.0.1");
    const answer = await got;
    assert.equal(answer.subarray(10).toString(), "echo:ping");
    assert.deepEqual(udpSeen, [`127.0.0.1:${echoPort}`]);
    const st = relay.stats(id)!;
    assert.ok(st.up >= 14 && st.down >= 19);
    s.close();
    c.destroy();
    await relay.stop(id);
  });

  it("gives a name-addressed answer a stand-in address, and sends to it by name", async () => {
    udpSeen.length = 0;
    const r = await relay.start(id, { kind: "socks5", host: "127.0.0.1", port: socksPort }, { socksNoAuth: true, udpNamesAsIp: true });
    const { c, reply } = await hello(Number(new URL(r.socksServer).port), 3, null);
    assert.equal(reply[1], 0);
    const s = dgram.createSocket("udp4");
    const send = (head: Buffer, body: string) => {
      const got = new Promise<Buffer>((res) => s.once("message", res));
      s.send(Buffer.concat([head, Buffer.from(body)]), reply.readUInt16BE(8), "127.0.0.1");
      return got;
    };
    const name = Buffer.from("echo.test");
    const first = await send(Buffer.concat([Buffer.from([0, 0, 0, 3, name.length]), name, Buffer.from([echoPort >> 8, echoPort & 255])]), "a");
    assert.equal(first[3], 1, "an address, not the name");
    assert.equal(first.subarray(4, 8).join("."), "198.18.0.1");
    assert.equal(first.readUInt16BE(8), echoPort);
    assert.equal(first.subarray(10).toString(), "echo:a");
    const second = await send(header("198.18.0.1", echoPort), "b");
    assert.equal(second.subarray(10).toString(), "echo:b");
    assert.deepEqual(udpSeen, [`echo.test:${echoPort}`, `echo.test:${echoPort}`], "the stand-in went out as the name");
    s.close();
    c.destroy();
    await relay.stop(id);
  });

  it("CONNECTs and refuses a wrong login", async () => {
    const r = await relay.start(id, { kind: "socks5", host: "127.0.0.1", port: socksPort });
    const port = Number(new URL(r.socksServer).port);
    const bad = await hello(port, 1, [r.username, "wrong"], webPort);
    assert.deepEqual([...bad.reply], [1, 1]);
    bad.c.destroy();
    const noLogin = await hello(port, 1, null, webPort);
    assert.equal(noLogin.reply[1], 0xff, "no login is refused unless asked for");
    noLogin.c.destroy();
    const { c, reply } = await hello(port, 1, [r.username, r.password], webPort);
    assert.equal(reply[1], 0);
    c.write("GET /s HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    assert.match((await read(c, 1e9)).toString(), /hello \/s/);
    await relay.stop(id);
  });

  it("takes SOCKS5 without a login when told to (Camoucat), and refuses UDP over an HTTP upstream", async () => {
    const r = await relay.start(id, { kind: "http", host: "127.0.0.1", port: 9 }, { socksNoAuth: true });
    const port = Number(new URL(r.socksServer).port);
    const { c, reply } = await hello(port, 3, null);
    assert.equal(reply[1], 7, "command not supported: UDP cannot leave");
    c.destroy();
    await relay.stop(id);
  });
});
