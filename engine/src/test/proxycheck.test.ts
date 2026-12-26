import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-proxycheck-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
const pc = await import("../proxycheck.js");

/* A STUN server that answers with the address each request came from, and SOCKS5 proxies in front of it. */
const closers: (() => void)[] = [];
let stunPort = 0;
/** Where each STUN request came from. */
const stunSeen: string[] = [];
/** The proxies' outgoing sockets: a request through a proxy comes from one of them. */
const exits = new Set<string>();

/**
 * The address the fake proxies send from, as an exit would. Linux answers on
 * all of 127/8; macOS has only 127.0.0.1 unless someone adds an alias.
 */
const EXIT = await new Promise<string>((resolve) => {
  const s = dgram.createSocket("udp4");
  s.once("error", () => {
    s.close();
    resolve("127.0.0.1");
  });
  s.bind(0, "127.0.0.7", () => {
    s.close();
    resolve("127.0.0.7");
  });
});

function xorMapped(address: string, port: number, txid: Buffer): Buffer {
  const attr = Buffer.alloc(12);
  attr.writeUInt16BE(0x0020, 0);
  attr.writeUInt16BE(8, 2);
  attr[5] = 1;
  attr.writeUInt16BE(port ^ 0x2112, 6);
  const ip = address.split(".").map(Number);
  attr.writeUInt32BE((((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) ^ 0x2112a442) >>> 0, 8);
  const head = Buffer.alloc(20);
  head.writeUInt16BE(0x0101, 0);
  head.writeUInt16BE(attr.length, 2);
  head.writeUInt32BE(0x2112a442, 4);
  txid.copy(head, 8);
  return Buffer.concat([head, attr]);
}

/**
 * A SOCKS5 proxy on 127.0.0.1: `udp` "relay" relays datagrams (sent out from
 * EXIT, as an exit would), "refuse" answers UDP ASSOCIATE with code 7,
 * "drop" accepts it and loses every datagram, "silent" never answers it.
 * `login` asks for user/pass.
 */
async function socks(udp: "relay" | "refuse" | "drop" | "silent", login: [string, string] | null = null): Promise<number> {
  const conns = new Set<net.Socket>();
  const server = net.createServer((c) => {
    conns.add(c);
    c.on("close", () => conns.delete(c));
    let buf = Buffer.alloc(0);
    let stage = 0;
    c.on("error", () => c.destroy());
    c.on("data", function onData(d: Buffer) {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2 + buf[1]) {
        buf = buf.subarray(2 + buf[1]);
        c.write(Buffer.from([5, login ? 2 : 0]));
        stage = login ? 1 : 2;
      }
      if (stage === 1 && buf.length >= 2 && buf.length >= 3 + buf[1] && buf.length >= 3 + buf[1] + buf[2 + buf[1]]) {
        const user = buf.subarray(2, 2 + buf[1]).toString();
        const pass = buf.subarray(3 + buf[1], 3 + buf[1] + buf[2 + buf[1]]).toString();
        buf = buf.subarray(3 + buf[1] + buf[2 + buf[1]]);
        const ok = !!login && user === login[0] && pass === login[1];
        c.write(Buffer.from([1, ok ? 0 : 1]));
        if (!ok) return void c.end();
        stage = 2;
      }
      if (stage === 2 && buf.length >= 10) {
        c.off("data", onData);
        if (udp === "silent") return;
        if (buf[1] !== 3 || udp === "refuse") return void c.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]));
        const front = dgram.createSocket("udp4");
        const back = dgram.createSocket("udp4");
        let client: dgram.RemoteInfo | null = null;
        let asked = Buffer.alloc(0);
        front.on("message", (m, from) => {
          if (udp === "drop") return;
          client = from;
          const byName = m[3] === 3;
          const end = byName ? 5 + m[4] : 8;
          asked = Buffer.from(m.subarray(0, end + 2));
          const host = byName ? m.subarray(5, end).toString() : m.subarray(4, 8).join(".");
          back.send(m.subarray(end + 2), m.readUInt16BE(end), host === "localhost" ? "127.0.0.1" : host);
        });
        // Answers come back framed as they were asked: by name or by address.
        back.on("message", (m) => client && front.send(Buffer.concat([asked, m]), client.port, client.address));
        front.bind(0, "127.0.0.1", () =>
          back.bind(0, EXIT, () => {
            exits.add(`${EXIT}:${back.address().port}`);
            const p = front.address().port;
            // An unspecified address: "where you reached me".
            c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, p >> 8, p & 255]));
          }),
        );
        c.on("close", () => {
          front.close();
          back.close();
        });
        c.resume();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    server.close();
    for (const c of conns) c.destroy();
  });
  return (server.address() as net.AddressInfo).port;
}

before(async () => {
  const stun = dgram.createSocket("udp4");
  stun.on("message", (msg, from) => {
    if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0001) return;
    stunSeen.push(`${from.address}:${from.port}`);
    stun.send(xorMapped(from.address, from.port, msg.subarray(8, 20)), from.port, from.address);
  });
  await new Promise<void>((r) => stun.bind(0, "127.0.0.1", () => r()));
  stunPort = stun.address().port;
  closers.push(() => stun.close());
});

after(() => {
  for (const c of closers) c();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("STUN messages", () => {
  it("reads XOR-MAPPED-ADDRESS (IPv4 and IPv6) and MAPPED-ADDRESS from an answer to our request", () => {
    const { packet, id } = pc.stunRequest();
    assert.equal(packet.length, 20);
    assert.equal(packet.readUInt16BE(0), 0x0001);
    assert.deepEqual(pc.stunMapped(xorMapped("203.0.113.9", 54321, id), id), { address: "203.0.113.9", port: 54321 });
    assert.equal(pc.stunMapped(xorMapped("203.0.113.9", 54321, Buffer.alloc(12)), id), null, "an answer to another request is not ours");

    // IPv6, XOR'd with the cookie and the transaction id.
    const ip6 = Buffer.from("20010db8000000000000000000000042", "hex");
    const key = Buffer.concat([Buffer.from([0x21, 0x12, 0xa4, 0x42]), id]);
    const attr = Buffer.concat([Buffer.from([0x00, 0x20, 0x00, 20, 0, 2, (3478 ^ 0x2112) >> 8, (3478 ^ 0x2112) & 255]), Buffer.from(ip6.map((b, i) => b ^ key[i]))]);
    const head = Buffer.alloc(20);
    head.writeUInt16BE(0x0101, 0);
    head.writeUInt16BE(attr.length, 2);
    head.writeUInt32BE(0x2112a442, 4);
    id.copy(head, 8);
    assert.deepEqual(pc.stunMapped(Buffer.concat([head, attr]), id), { address: "2001:db8::42", port: 3478 });

    // An old server's plain MAPPED-ADDRESS.
    const plain = Buffer.from([0x00, 0x01, 0x00, 0x08, 0, 1, 0x0d, 0x96, 198, 51, 100, 4]);
    head.writeUInt16BE(plain.length, 2);
    assert.deepEqual(pc.stunMapped(Buffer.concat([head, plain]), id), { address: "198.51.100.4", port: 3478 });
  });

  it("reads the STUN server setting, with a public default", () => {
    assert.deepEqual(pc.stunServerOf(""), { host: "stun.l.google.com", port: 19302 });
    assert.deepEqual(pc.stunServerOf(undefined), { host: "stun.l.google.com", port: 19302 });
    assert.deepEqual(pc.stunServerOf("stun:stun.example.org"), { host: "stun.example.org", port: 3478 });
    assert.deepEqual(pc.stunServerOf("10.0.0.1:3479"), { host: "10.0.0.1", port: 3479 });
    assert.deepEqual(pc.stunServerOf("[2001:db8::1]:3478"), { host: "2001:db8::1", port: 3478 });
    assert.throws(() => pc.stunServerOf("a b:1"), /host:port/);
    assert.throws(() => pc.stunServerOf("h:99999"), /host:port/);
  });
});

describe("the UDP check", () => {
  it("finds UDP through a SOCKS5 proxy, and the address it leaves from", async () => {
    const port = await socks("relay");
    const from = stunSeen.length;
    const r = await pc.udpCheck({ kind: "socks5", host: "127.0.0.1", port }, { host: "127.0.0.1", port: stunPort });
    assert.deepEqual(r, { udp: true, udpIp: EXIT, udpError: null });
    const seen = stunSeen.slice(from);
    assert.ok(seen.length && seen.every((a) => exits.has(a)), "the STUN request left from the proxy's side, never from here");
  });

  it("asks the STUN server by name, so the proxy resolves it, and logs in", async () => {
    const port = await socks("relay", ["user", "p:ss"]);
    const r = await pc.udpCheck({ kind: "socks5", host: "127.0.0.1", port, username: "user", password: "p:ss" }, { host: "localhost", port: stunPort });
    assert.deepEqual(r, { udp: true, udpIp: EXIT, udpError: null });
  });

  it("says no UDP when the proxy refuses UDP ASSOCIATE, or for kinds that have none", async () => {
    const port = await socks("refuse");
    const r = await pc.udpCheck({ kind: "socks5", host: "127.0.0.1", port }, { host: "127.0.0.1", port: stunPort });
    assert.equal(r.udp, false);
    assert.match(String(r.udpError), /does not relay UDP/);
    for (const kind of ["http", "https", "socks4"] as const) {
      const x = await pc.udpCheck({ kind, host: "127.0.0.1", port: 1 }, { host: "127.0.0.1", port: stunPort });
      assert.deepEqual([x.udp, x.udpIp], [false, null], kind);
      assert.match(String(x.udpError), /TCP only/);
    }
  });

  it("says no UDP when the proxy takes datagrams but nothing comes back", async () => {
    const port = await socks("drop");
    const t0 = Date.now();
    const r = await pc.udpCheck({ kind: "socks5", host: "127.0.0.1", port }, { host: "127.0.0.1", port: stunPort }, 1500);
    assert.equal(r.udp, false);
    assert.match(String(r.udpError), /no answer from the STUN server/);
    assert.ok(Date.now() - t0 < 4000, "it gives up after its wait");
  });

  it("gives up on a proxy that never answers the UDP request", async () => {
    const port = await socks("silent");
    const t0 = Date.now();
    const r = await pc.udpCheck({ kind: "socks5", host: "127.0.0.1", port }, { host: "127.0.0.1", port: stunPort }, 1500);
    assert.deepEqual([r.udp, r.udpIp], [false, null]);
    assert.match(String(r.udpError), /timed out/);
    assert.ok(Date.now() - t0 < 4000, "it gives up after its wait");
  });

  it("does not run for a proxy that is not valid", async () => {
    await assert.rejects(pc.check({ proxy: { kind: "socks5", host: "", port: 0 } }), /not valid/);
  });

  it("reports nothing about UDP for a dead proxy", async () => {
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", () => r()));
    const port = (dead.address() as net.AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const r = await pc.check({ proxy: { kind: "socks5", host: "127.0.0.1", port }, stun: `127.0.0.1:${stunPort}` });
    assert.equal(r.ok, false);
    assert.deepEqual([r.udp, r.udpIp, r.udpError], [null, null, null]);
  });
});
