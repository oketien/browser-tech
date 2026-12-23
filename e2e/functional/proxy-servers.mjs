// Local network fixtures for the proxy tests (group F): a web server, proxies
// of every kind the app takes (HTTP, HTTPS, SOCKS4/4a, SOCKS5, with or without
// a login, SOCKS5 UDP), a STUN server, a DNS and DoH server, test certificates,
// and Xray / wireproxy-awg run as the far side of a tunnel.
//
// How the tests prove where traffic went, without the internet:
// - Pages are asked for at names under TEST_DOMAIN ("*.camou.test"), which no
//   DNS resolves: only the test proxies (and tunnel servers) map them to the
//   local web server. A page that loads was fetched through a proxy, and the
//   browser cannot have resolved the name itself.
// - Every connection a test proxy (or tunnel server) opens to a local server
//   leaves from EGRESS (127.0.0.9), so the web, STUN and DNS servers know
//   whether a request came through the proxy (127.0.0.9) or straight from the
//   browser (127.0.0.1 or a LAN address).

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

export const TEST_DOMAIN = "camou.test";
export const EGRESS = "127.0.0.9";

/** Hosts the app itself looks the exit IP up at (camoucore, proxycheck.ts): the test proxies let these reach the internet. */
export const LOOKUP_HOSTS = [
  "api.ipify.org",
  "checkip.amazonaws.com",
  "ipinfo.io",
  "icanhazip.com",
  "ifconfig.co",
  "ipecho.net",
  "ip-api.com",
  "www.google.com",
  "api6.ipify.org",
  "v6.ident.me",
];

export function isTestHost(host) {
  const h = String(host).toLowerCase();
  return h === TEST_DOMAIN || h.endsWith(`.${TEST_DOMAIN}`);
}

/* ------------------------------------------------------------ web server */

/**
 * A recording web server on 127.0.0.1 (and `extraHosts`, other loopback
 * addresses), any port. Each request is kept with its Host header and the
 * address it came from. Routes: path -> (req, res, body).
 */
export async function startWeb(routes = {}, { extraHosts = [], tls: tlsOpts = null } = {}) {
  const requests = [];
  const handler = (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const entry = {
        at: Date.now(),
        method: req.method,
        url: req.url,
        host: String(req.headers.host ?? "").replace(/:\d+$/, ""),
        headers: req.headers,
        body,
        remote: req.socket.remoteAddress?.replace(/^::ffff:/, ""),
        remotePort: req.socket.remotePort,
        local: req.socket.localAddress?.replace(/^::ffff:/, ""),
      };
      requests.push(entry);
      const route = routes[new URL(req.url, "http://x").pathname];
      if (route) return route(req, res, body, entry);
      if (req.url.startsWith("/echo")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, remote: entry.remote }));
      }
      if (req.url.startsWith("/big")) {
        // 300 KB of text: big enough to see in the traffic counters.
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(`<!doctype html><title>Big</title><pre>${"0123456789abcdef".repeat(300 * 64)}</pre>`);
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html><head><title>Test page</title></head><body><h1>Test page</h1><p id="host">${entry.host}</p><p id="path">${req.url}</p><p id="remote">${entry.remote}</p></body></html>`);
    });
  };
  const servers = [];
  const first = http.createServer(handler);
  await new Promise((resolve, reject) => first.once("error", reject).listen(0, "127.0.0.1", resolve));
  servers.push(first);
  const { port } = first.address();
  for (const h of extraHosts) {
    const s = http.createServer(handler);
    await new Promise((resolve, reject) => s.once("error", reject).listen(port, h, resolve));
    servers.push(s);
  }
  // The same pages over HTTPS (a certificate of the test CA), on a port of their own.
  let tlsPort = null;
  if (tlsOpts) {
    const s = https.createServer(tlsOpts, handler);
    await new Promise((resolve, reject) => s.once("error", reject).listen(0, "127.0.0.1", resolve));
    servers.push(s);
    tlsPort = s.address().port;
  }
  return {
    port,
    tlsPort,
    url: `http://127.0.0.1:${port}`,
    requests,
    /** Requests whose Host header is `host` (and path starts with `prefix`). */
    hits: (host, prefix = "/") => requests.filter((r) => r.host === host && r.url.startsWith(prefix)),
    close: () => Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); }))),
  };
}

/* ------------------------------------------------------------ routing */

/**
 * Where a test proxy sends a connection: `*.camou.test` (any port) to the web
 * server, ip-api.com:80 to a fake ip-api when one is given, 127.0.0.1 to
 * itself (STUN, local servers), the exit-IP lookup hosts to the internet when
 * `internet` is on, anything else refused.
 */
export function routeTo({ web, ipApi = null, internet = true, lookups = null, extra = {} } = {}) {
  return (host, port) => {
    const h = String(host).toLowerCase().replace(/^\[|\]$/g, "");
    if (extra[h]) return typeof extra[h] === "function" ? extra[h](port) : extra[h];
    if (isTestHost(h)) return { host: "127.0.0.1", port: port === 443 && web.tlsPort ? web.tlsPort : web.port, local: true };
    if (h === "ip-api.com" && ipApi) return { host: "127.0.0.1", port: ipApi.port, local: true };
    if (h === "127.0.0.1" || h === "localhost") return { host: "127.0.0.1", port, local: true };
    // The fake internet answers the HTTPS lookups (IPv4 only: the IPv6-only hosts stay unreachable).
    if (lookups && port === 443 && lookups.hosts.includes(h)) return { host: "127.0.0.1", port: lookups.port, local: true };
    if (internet && LOOKUP_HOSTS.includes(h)) return { host: h, port, local: false };
    return null;
  };
}

/** Names the fake internet (startFakeInternet) holds a certificate for. */
export const FAKE_INTERNET_HOSTS = ["api.ipify.org", "checkip.amazonaws.com", "ipinfo.io", "icanhazip.com", "ifconfig.co", "ipecho.net", "www.google.com"];

/**
 * The HTTPS side of the internet the app talks to by design, played locally
 * with a certificate of the test CA (the app gets NODE_EXTRA_CA_CERTS): the
 * exit-IP services answer `ip` (camoucore and proxycheck.ts look the exit up
 * there) and www.google.com answers 204 (proxycheck.ts times a TLS handshake
 * to it). `ip` can be changed while it runs (set exit). Requests are kept.
 */
export async function startFakeInternet({ certs, ip = "81.2.69.142" }) {
  const requests = [];
  const state = { ip };
  const server = https.createServer({ key: certs.key, cert: certs.cert }, (req, res) => {
    const host = String(req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    requests.push({ at: Date.now(), host, url: req.url, remote: req.socket.remoteAddress });
    if (host === "www.google.com") {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`${state.ip}\n`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: server.address().port,
    hosts: FAKE_INTERNET_HOSTS,
    requests,
    set exit(v) {
      state.ip = v;
    },
    get exit() {
      return state.ip;
    },
    close: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}

function dial(target) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: target.host, port: target.port, ...(target.local ? { localAddress: EGRESS } : {}) });
    const timer = setTimeout(() => s.destroy(new Error("connect timeout")), 20_000);
    s.once("connect", () => {
      clearTimeout(timer);
      s.off("error", reject);
      resolve(s);
    });
    s.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function pipeBoth(a, b, counters) {
  a.on("data", (d) => (counters.up += d.length));
  b.on("data", (d) => (counters.down += d.length));
  a.pipe(b);
  b.pipe(a);
  const end = () => {
    a.destroy();
    b.destroy();
  };
  a.on("error", end);
  b.on("error", end);
  a.on("close", end);
  b.on("close", end);
}

/**
 * Bytes from `sock` until `enough(buf)` returns how many make the message.
 * The socket is paused again before it resolves, with the rest put back, so
 * nothing is lost before the next reader (or pipe) takes over.
 */
function readUntil(sock, enough, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length > limit) return done(new Error("too much"));
      const n = enough(buf);
      if (n == null) return;
      sock.off("data", onData);
      sock.off("error", done);
      sock.off("close", onClose);
      sock.pause();
      if (buf.length > n) sock.unshift(buf.subarray(n));
      resolve(buf.subarray(0, n));
    };
    const onClose = () => done(new Error("closed"));
    const done = (e) => {
      sock.off("data", onData);
      sock.off("close", onClose);
      reject(e);
    };
    sock.on("data", onData);
    sock.once("error", done);
    sock.once("close", onClose);
    sock.resume();
  });
}

function addrOf(buf, at) {
  const t = buf[at];
  if (t === 1) return buf.length >= at + 7 ? { host: [...buf.subarray(at + 1, at + 5)].join("."), port: buf.readUInt16BE(at + 5), end: at + 7, atyp: "ipv4" } : null;
  if (t === 4) {
    if (buf.length < at + 19) return null;
    const parts = [];
    for (let i = 0; i < 8; i++) parts.push(buf.readUInt16BE(at + 1 + i * 2).toString(16));
    return { host: parts.join(":"), port: buf.readUInt16BE(at + 17), end: at + 19, atyp: "ipv6" };
  }
  if (t === 3) {
    if (buf.length < at + 2) return null;
    const end = at + 2 + buf[at + 1];
    return buf.length >= end + 2 ? { host: buf.subarray(at + 2, end).toString("latin1"), port: buf.readUInt16BE(end), end: end + 2, atyp: "domain" } : null;
  }
  return { host: "", port: 0, end: buf.length, atyp: "bad" };
}

function encodeAddr(host, port) {
  let a;
  if (net.isIPv4(host)) a = Buffer.from([1, ...host.split(".").map(Number)]);
  else {
    const name = Buffer.from(host);
    a = Buffer.concat([Buffer.from([3, name.length]), name]);
  }
  return Buffer.concat([a, Buffer.from([port >> 8, port & 255])]);
}

/* ------------------------------------------------------------ proxies */

/**
 * A test proxy on 127.0.0.1. Options:
 * - kinds: the protocols it speaks ("http", "socks4", "socks5"); anything
 *   else is refused and logged (so a test sees the app speak the wrong one)
 * - auth: {username, password}: HTTP Basic, SOCKS5 user/pass, SOCKS4 user id
 * - udp: SOCKS5 UDP ASSOCIATE (datagrams leave from EGRESS)
 * - tls: {key, cert}: an HTTPS proxy (TLS between the client and the proxy)
 * - route: (host, port) -> {host, port, local} | null (see routeTo)
 * Every request is in `log`: {via, cmd, host, port, atyp, user, ok, reason,
 * clientPort}; UDP datagrams in `datagrams`.
 */
export async function startProxy({ name = "proxy", kinds = ["http"], auth = null, udp = false, tls: tlsOpts = null, route }) {
  const log = [];
  const datagrams = [];
  const counters = { up: 0, down: 0 };
  const sockets = new Set();
  const udpSockets = new Set();

  const record = (e) => {
    log.push({ at: Date.now(), ...e });
    return log[log.length - 1];
  };

  const onConn = (sock, clientPort) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => sock.destroy());
    sock.once("readable", () => {
      const first = sock.read(1);
      if (!first) return sock.destroy();
      sock.unshift(first);
      const kind = first[0] === 5 ? "socks5" : first[0] === 4 ? "socks4" : "http";
      if (!kinds.includes(kind)) {
        record({ via: kind, cmd: "refused-protocol", ok: false, clientPort, reason: `${name} does not speak ${kind}` });
        return sock.destroy();
      }
      const run = kind === "socks5" ? socks5 : kind === "socks4" ? socks4 : httpProxy;
      run(sock, clientPort).catch((e) => {
        record({ via: kind, cmd: "error", ok: false, clientPort, reason: e.message });
        sock.destroy();
      });
    });
  };

  async function socks5(sock, clientPort) {
    const hello = await readUntil(sock, (b) => (b.length >= 2 && b.length >= 2 + b[1] ? 2 + b[1] : null));
    const methods = [...hello.subarray(2)];
    let user = null;
    if (auth) {
      if (!methods.includes(2)) {
        record({ via: "socks5", cmd: "auth", ok: false, clientPort, reason: `no user/pass method offered (${methods.join(",")})` });
        sock.end(Buffer.from([5, 0xff]));
        return;
      }
      sock.write(Buffer.from([5, 2]));
      const a = await readUntil(sock, (b) => {
        if (b.length < 2 || b.length < 3 + b[1]) return null;
        const n = 3 + b[1] + b[2 + b[1]];
        return b.length >= n ? n : null;
      });
      user = a.subarray(2, 2 + a[1]).toString();
      const pass = a.subarray(3 + a[1], 3 + a[1] + a[2 + a[1]]).toString();
      const ok = user === auth.username && pass === auth.password;
      sock.write(Buffer.from([1, ok ? 0 : 1]));
      if (!ok) {
        record({ via: "socks5", cmd: "auth", ok: false, user, clientPort, reason: "wrong login" });
        sock.end();
        return;
      }
    } else if (methods.includes(0)) {
      sock.write(Buffer.from([5, 0]));
    } else {
      sock.end(Buffer.from([5, 0xff]));
      return;
    }
    const req = await readUntil(sock, (b) => (b.length < 4 ? null : (addrOf(b, 3)?.end ?? null)));
    const cmd = req[1];
    const dst = addrOf(req, 3);
    if (cmd === 1) {
      const target = route(dst.host, dst.port);
      const e = record({ via: "socks5", cmd: "connect", host: dst.host, port: dst.port, atyp: dst.atyp, user, clientPort, ok: !!target });
      if (!target) {
        e.reason = "not routed";
        sock.end(Buffer.concat([Buffer.from([5, 2, 0]), encodeAddr("0.0.0.0", 0)]));
        return;
      }
      let remote;
      try {
        remote = await dial(target);
      } catch (err) {
        e.ok = false;
        e.reason = err.message;
        sock.end(Buffer.concat([Buffer.from([5, 5, 0]), encodeAddr("0.0.0.0", 0)]));
        return;
      }
      sock.write(Buffer.concat([Buffer.from([5, 0, 0]), encodeAddr("127.0.0.1", 1)]));
      pipeBoth(sock, remote, counters);
      return;
    }
    if (cmd === 3 && udp) {
      record({ via: "socks5", cmd: "udp-associate", host: dst.host, port: dst.port, atyp: dst.atyp, user, clientPort, ok: true });
      const front = dgram.createSocket("udp4");
      const back = dgram.createSocket("udp4");
      udpSockets.add(front);
      udpSockets.add(back);
      await new Promise((r) => front.bind(0, "127.0.0.1", r));
      await new Promise((r) => back.bind(0, EGRESS, r));
      let client = null;
      front.on("message", (msg, from) => {
        if (msg.length < 10 || msg[2] !== 0) return;
        client = { address: from.address, port: from.port };
        const a = addrOf(msg, 3);
        if (!a) return;
        const target = route(a.host, a.port);
        datagrams.push({ at: Date.now(), dir: "out", host: a.host, port: a.port, atyp: a.atyp, bytes: msg.length - a.end, from: `${from.address}:${from.port}`, ok: !!target });
        if (!target) return;
        const send = (ip) => back.send(msg.subarray(a.end), target.port, ip);
        if (net.isIP(target.host)) send(target.host);
        else dns.lookup(target.host, { family: 4 }, (err, ip) => !err && send(ip));
      });
      back.on("message", (msg, from) => {
        if (!client) return;
        datagrams.push({ at: Date.now(), dir: "in", host: from.address, port: from.port, bytes: msg.length });
        front.send(Buffer.concat([Buffer.from([0, 0, 0]), encodeAddr(from.address, from.port), msg]), client.port, client.address);
      });
      const end = () => {
        for (const u of [front, back]) {
          udpSockets.delete(u);
          try {
            u.close();
          } catch {
            /* closed */
          }
        }
      };
      sock.on("close", end);
      sock.write(Buffer.concat([Buffer.from([5, 0, 0]), encodeAddr("127.0.0.1", front.address().port)]));
      sock.resume();
      return;
    }
    record({ via: "socks5", cmd: cmd === 3 ? "udp-refused" : `cmd-${cmd}`, host: dst.host, port: dst.port, user, clientPort, ok: false });
    sock.end(Buffer.concat([Buffer.from([5, 7, 0]), encodeAddr("0.0.0.0", 0)]));
  }

  async function socks4(sock, clientPort) {
    // VN CD DSTPORT DSTIP USERID\0 [HOST\0 for 4a]
    const req = await readUntil(sock, (b) => {
      if (b.length < 9) return null;
      const z = b.indexOf(0, 8);
      if (z < 0) return null;
      const is4a = b[4] === 0 && b[5] === 0 && b[6] === 0 && b[7] !== 0;
      if (!is4a) return z + 1;
      const z2 = b.indexOf(0, z + 1);
      return z2 < 0 ? null : z2 + 1;
    });
    const port = req.readUInt16BE(2);
    const user = req.subarray(8, req.indexOf(0, 8)).toString();
    const is4a = req[4] === 0 && req[5] === 0 && req[6] === 0 && req[7] !== 0;
    const host = is4a ? req.subarray(req.indexOf(0, 8) + 1, req.length - 1).toString() : [...req.subarray(4, 8)].join(".");
    const e = record({ via: "socks4", cmd: req[1] === 1 ? "connect" : `cmd-${req[1]}`, host, port, atyp: is4a ? "domain" : "ipv4", user, clientPort, ok: false });
    if (auth && user !== auth.username) {
      e.reason = "wrong user id";
      sock.end(Buffer.from([0, 93, 0, 0, 0, 0, 0, 0]));
      return;
    }
    const target = req[1] === 1 ? route(host, port) : null;
    if (!target) {
      e.reason = "not routed";
      sock.end(Buffer.from([0, 91, 0, 0, 0, 0, 0, 0]));
      return;
    }
    let remote;
    try {
      remote = await dial(target);
    } catch (err) {
      e.reason = err.message;
      sock.end(Buffer.from([0, 91, 0, 0, 0, 0, 0, 0]));
      return;
    }
    e.ok = true;
    sock.write(Buffer.from([0, 90, 0, 0, 0, 0, 0, 0]));
    pipeBoth(sock, remote, counters);
  }

  async function httpProxy(sock, clientPort) {
    const raw = await readUntil(sock, (b) => {
      const i = b.indexOf("\r\n\r\n");
      return i < 0 ? null : i + 4;
    });
    const text = raw.toString("latin1");
    const [line, ...headerLines] = text.split("\r\n");
    const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(line);
    if (!m) {
      record({ via: "http", cmd: "bad", clientPort, ok: false, reason: line.slice(0, 80) });
      return sock.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
    }
    const headers = headerLines.filter(Boolean).map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()]);
    const get = (k) => headers.find(([x]) => x.toLowerCase() === k)?.[1];
    let user = null;
    const pa = get("proxy-authorization");
    if (pa && /^basic /i.test(pa)) user = Buffer.from(pa.slice(6), "base64").toString().split(":")[0];
    const authOk = !auth || pa === `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
    const via = tlsOpts ? "https" : "http";
    if (m[1] === "CONNECT") {
      const hm = /^\[?([^\]]+?)\]?:(\d+)$/.exec(m[2]);
      const e = record({ via, cmd: "connect", host: hm?.[1], port: Number(hm?.[2]), atyp: net.isIP(hm?.[1] ?? "") ? "ip" : "domain", user, clientPort, ok: false });
      if (!authOk) {
        e.reason = "407";
        return sock.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\n\r\n');
      }
      const target = hm && route(hm[1], Number(hm[2]));
      if (!target) {
        e.reason = "not routed";
        return sock.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      }
      let remote;
      try {
        remote = await dial(target);
      } catch (err) {
        e.reason = err.message;
        return sock.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      }
      e.ok = true;
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      pipeBoth(sock, remote, counters);
      return;
    }
    let url;
    try {
      url = new URL(m[2]);
    } catch {
      record({ via, cmd: "get", clientPort, ok: false, reason: `not absolute: ${m[2]}` });
      return sock.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = Number(url.port || 80);
    const e = record({ via, cmd: m[1].toLowerCase(), host, port, atyp: net.isIP(host) ? "ip" : "domain", path: url.pathname + url.search, user, clientPort, ok: false });
    if (!authOk) {
      e.reason = "407";
      return sock.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\n\r\n');
    }
    const target = route(host, port);
    if (!target) {
      e.reason = "not routed";
      return sock.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    }
    let remote;
    try {
      remote = await dial(target);
    } catch (err) {
      e.reason = err.message;
      return sock.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
    }
    e.ok = true;
    const keep = headers.filter(([k]) => !/^(proxy-authorization|proxy-connection|connection)$/i.test(k));
    remote.write(`${m[1]} ${url.pathname}${url.search} HTTP/1.1\r\n${keep.map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\nConnection: close\r\n\r\n`);
    pipeBoth(sock, remote, counters);
  }

  const server = tlsOpts
    ? tls.createServer({ key: tlsOpts.key, cert: tlsOpts.cert }, (s) => onConn(s, s.remotePort))
    : net.createServer((s) => onConn(s, s.remotePort));
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const login = auth ? `${encodeURIComponent(auth.username)}:${encodeURIComponent(auth.password)}@` : "";
  return {
    name,
    port,
    log,
    datagrams,
    counters,
    /** A line the app's importer reads: kind://user:pass@127.0.0.1:port */
    line: (kind = kinds[0]) => `${kind}://${login}127.0.0.1:${port}`,
    /** Profile proxy settings for this proxy. */
    settings: (kind = kinds[0], more = {}) => ({ kind, host: "127.0.0.1", port, username: auth?.username ?? "", password: auth?.password ?? "", ...more }),
    /** Requests for `host` that went through. */
    to: (host) => log.filter((e) => e.host === host && e.ok),
    reset: () => {
      log.length = 0;
      datagrams.length = 0;
    },
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        for (const u of udpSockets) {
          try {
            u.close();
          } catch {
            /* closed */
          }
        }
        server.close(() => resolve());
      }),
  };
}

/** A port on 127.0.0.1 that refuses connections (a dead proxy). */
export async function deadPort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/* ------------------------------------------------------------ fake ip-api */

/** Answers like ip-api.com/json for one made-up exit, and counts who asked. */
export async function startFakeIpApi(answer = {}) {
  const data = {
    status: "success",
    query: "81.2.69.142",
    country: "United Kingdom",
    countryCode: "GB",
    city: "London",
    timezone: "Europe/London",
    lat: 51.5,
    lon: -0.12,
    isp: "Camou Test ISP",
    org: "Camou Test",
    as: "AS64500 Camou Test",
    mobile: false,
    proxy: false,
    hosting: false,
    ...answer,
  };
  return startWeb({
    "/json": (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    },
    "/json/": (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    },
  });
}

/* ------------------------------------------------------------ STUN */

/**
 * A STUN server (RFC 5389 Binding) on 127.0.0.1. It answers with the address
 * each request came from, so a srflx candidate shows whether the browser's UDP
 * went through the proxy (EGRESS) or straight out.
 */
export async function startStun({ host = "127.0.0.1" } = {}) {
  const seen = [];
  const sock = dgram.createSocket("udp4");
  sock.on("message", (msg, from) => {
    if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0001 || msg.readUInt32BE(4) !== 0x2112a442) return;
    seen.push({ at: Date.now(), address: from.address, port: from.port });
    const attr = Buffer.alloc(12);
    attr.writeUInt16BE(0x0020, 0);
    attr.writeUInt16BE(8, 2);
    attr[5] = 1;
    attr.writeUInt16BE(from.port ^ 0x2112, 6);
    const ip = from.address.split(".").map(Number);
    attr.writeUInt32BE((((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) ^ 0x2112a442) >>> 0, 8);
    const head = Buffer.alloc(20);
    head.writeUInt16BE(0x0101, 0);
    head.writeUInt16BE(attr.length, 2);
    msg.copy(head, 4, 4, 20);
    sock.send(Buffer.concat([head, attr]), from.port, from.address);
  });
  await new Promise((r) => sock.bind(0, host, r));
  return { host, port: sock.address().port, url: `stun:${host}:${sock.address().port}`, seen, close: () => new Promise((r) => sock.close(r)) };
}

/** Runs in a page: ICE candidates gathered with a STUN server; returns {candidates, sdp, error}. */
export const gatherIce = async (stun) => {
  try {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: stun }] });
    const candidates = [];
    pc.onicecandidate = (e) => e.candidate && e.candidate.candidate && candidates.push(e.candidate.candidate);
    pc.createDataChannel("probe");
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 10_000);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === "complete") {
          clearTimeout(t);
          resolve();
        }
      };
    });
    const sdp = pc.localDescription?.sdp ?? "";
    pc.close();
    return { candidates, sdp, error: null };
  } catch (e) {
    return { candidates: [], sdp: "", error: String(e) };
  }
};

/** This machine's own addresses (not loopback): what a WebRTC leak would show. */
export function realAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (!a.internal) out.push(a.address.toLowerCase());
  }
  return out;
}

/* ------------------------------------------------------------ DNS and DoH */

function readName(buf, at) {
  const labels = [];
  let i = at;
  let jumped = false;
  let end = at;
  for (let guard = 0; guard < 128; guard++) {
    const len = buf[i];
    if (len === 0) {
      if (!jumped) end = i + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) end = i + 2;
      i = ((len & 0x3f) << 8) | buf[i + 1];
      jumped = true;
      continue;
    }
    labels.push(buf.subarray(i + 1, i + 1 + len).toString("latin1"));
    i += 1 + len;
  }
  return { name: labels.join("."), end };
}

/** A DNS answer for `query` (wire format): A records from `answer(name)` (array of IPv4, or null for NXDOMAIN). */
export function dnsAnswer(query, answer) {
  const id = query.readUInt16BE(0);
  const q = readName(query, 12);
  const qtype = query.readUInt16BE(q.end);
  const question = query.subarray(12, q.end + 4);
  const ips = answer(q.name.toLowerCase(), qtype);
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  const rcode = ips === null ? 3 : 0;
  head.writeUInt16BE(0x8180 | rcode, 2); // response, recursion desired + available
  head.writeUInt16BE(1, 4);
  const records = qtype === 1 && ips ? ips : [];
  head.writeUInt16BE(records.length, 6);
  const rr = records.map((ip) => {
    const r = Buffer.alloc(16);
    r.writeUInt16BE(0xc00c, 0);
    r.writeUInt16BE(1, 2);
    r.writeUInt16BE(1, 4);
    r.writeUInt32BE(30, 6);
    r.writeUInt16BE(4, 10);
    ip.split(".").forEach((n, k) => (r[12 + k] = Number(n)));
    return r;
  });
  return { name: q.name.toLowerCase(), qtype, reply: Buffer.concat([head, question, ...rr]) };
}

/** A DNS server (UDP and TCP) on `host`: answer(name, qtype) -> [ipv4...] | null. Every question is kept in `queries`. */
export async function startDns(answer, { host = "127.0.0.1" } = {}) {
  const queries = [];
  const udp = dgram.createSocket("udp4");
  udp.on("message", (msg, from) => {
    try {
      const a = dnsAnswer(msg, answer);
      queries.push({ at: Date.now(), name: a.name, qtype: a.qtype, from: from.address, proto: "udp" });
      udp.send(a.reply, from.port, from.address);
    } catch {
      /* not a query */
    }
  });
  await new Promise((r) => udp.bind(0, host, r));
  const port = udp.address().port;
  const tcp = net.createServer((s) => {
    s.on("error", () => s.destroy());
    readUntil(s, (b) => (b.length >= 2 && b.length >= 2 + b.readUInt16BE(0) ? 2 + b.readUInt16BE(0) : null))
      .then((m) => {
        const a = dnsAnswer(m.subarray(2), answer);
        queries.push({ at: Date.now(), name: a.name, qtype: a.qtype, from: s.remoteAddress, proto: "tcp" });
        const len = Buffer.alloc(2);
        len.writeUInt16BE(a.reply.length);
        s.end(Buffer.concat([len, a.reply]));
      })
      .catch(() => s.destroy());
  });
  await new Promise((r) => tcp.listen(port, host, r));
  return { host, port, queries, close: () => Promise.all([new Promise((r) => udp.close(r)), new Promise((r) => tcp.close(r))]) };
}

/** A DoH server (RFC 8484, GET and POST) on https://127.0.0.1:port/dns-query with `cert`. */
export async function startDoh(answer, { key, cert }) {
  const queries = [];
  const server = https.createServer({ key, cert }, (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        let msg;
        if (req.method === "GET") {
          const p = new URL(req.url, "https://x").searchParams.get("dns") ?? "";
          msg = Buffer.from(p.replace(/-/g, "+").replace(/_/g, "/"), "base64");
        } else msg = Buffer.concat(chunks);
        const a = dnsAnswer(msg, answer);
        queries.push({ at: Date.now(), name: a.name, qtype: a.qtype, method: req.method });
        res.writeHead(200, { "Content-Type": "application/dns-message", "Cache-Control": "max-age=30" });
        res.end(a.reply);
      } catch {
        res.writeHead(400);
        res.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return { port, url: `https://127.0.0.1:${port}/dns-query`, queries, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

/* ------------------------------------------------------------ certificates */

/**
 * A test CA and a server certificate for 127.0.0.1, localhost and
 * *.camou.test, made with openssl in `dir`. Returns PEM strings, the file
 * paths and the leaf's SHA-256 (hex, as Xray's pcs pin takes it).
 */
export function makeCerts(dir, { names = [] } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const p = (f) => path.join(dir, f);
  const ossl = (...args) => execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  ossl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", p("ca.key"), "-out", p("ca.pem"), "-days", "3", "-subj", "/CN=Camou Functional Test CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  ossl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", p("leaf.key"), "-out", p("leaf.csr"), "-subj", "/CN=camou.test");
  fs.writeFileSync(p("leaf.ext"), `subjectAltName=${["IP:127.0.0.1", "DNS:localhost", "DNS:camou.test", "DNS:*.camou.test", ...names.map((n) => `DNS:${n}`)].join(",")}\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n`);
  ossl("x509", "-req", "-in", p("leaf.csr"), "-CA", p("ca.pem"), "-CAkey", p("ca.key"), "-CAcreateserial", "-out", p("leaf.pem"), "-days", "3", "-extfile", p("leaf.ext"));
  const leafPem = fs.readFileSync(p("leaf.pem"), "utf8");
  const der = Buffer.from(leafPem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""), "base64");
  return {
    dir,
    caPem: fs.readFileSync(p("ca.pem"), "utf8"),
    caFile: p("ca.pem"),
    key: fs.readFileSync(p("leaf.key"), "utf8"),
    cert: leafPem,
    keyFile: p("leaf.key"),
    certFile: p("leaf.pem"),
    leafSha256: crypto.createHash("sha256").update(der).digest("hex"),
  };
}

/* ------------------------------------------------------------ tunnel servers */

/** Starts `bin` with `args` and waits until `port` on 127.0.0.1 accepts (TCP) or a moment passes (UDP-only). */
export async function runServer(bin, args, { cwd, tcpPort = null, udpOnly = false, label = path.basename(bin) } = {}) {
  let out = "";
  const proc = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  const keep = (d) => {
    out = (out + d.toString()).slice(-5_000_000); // whole runs: tests read it from a mark
  };
  proc.stdout.on("data", keep);
  proc.stderr.on("data", keep);
  let exited = null;
  proc.once("exit", (code, signal) => (exited = { code, signal }));
  const until = Date.now() + 15_000;
  for (;;) {
    if (exited) throw new Error(`${label} exited (${exited.code ?? exited.signal}): ${out.slice(-2000)}`);
    if (udpOnly) {
      if (Date.now() > until - 13_500) break;
    } else if (tcpPort) {
      const ok = await new Promise((r) => {
        const s = net.connect(tcpPort, "127.0.0.1");
        s.once("connect", () => (s.destroy(), r(true)));
        s.once("error", () => (s.destroy(), r(false)));
      });
      if (ok) break;
    }
    if (Date.now() > until) throw new Error(`${label} did not start: ${out.slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    proc,
    output: () => out,
    stop: () =>
      new Promise((resolve) => {
        if (exited) return resolve();
        proc.once("exit", () => resolve());
        proc.kill("SIGTERM");
        setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* gone */
          }
        }, 3000).unref();
      }),
  };
}

export async function freeTcpPort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

export async function freeUdpPort() {
  const s = dgram.createSocket("udp4");
  await new Promise((r) => s.bind(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/** `n` consecutive UDP ports free on 127.0.0.1 (a Hysteria2 port-hopping range); returns the first. */
export async function freeUdpRange(n) {
  for (let tries = 0; tries < 50; tries++) {
    const first = 20000 + crypto.randomInt(30000);
    const socks = [];
    try {
      for (let i = 0; i < n; i++) {
        const s = dgram.createSocket("udp4");
        socks.push(s);
        await new Promise((resolve, reject) => {
          s.once("error", reject);
          s.bind(first + i, "127.0.0.1", resolve);
        });
      }
      return first;
    } catch {
      /* taken: another try */
    } finally {
      for (const s of socks) {
        try {
          s.close();
        } catch {
          /* never bound */
        }
      }
    }
  }
  throw new Error(`no ${n} free UDP ports in a row`);
}

/** Which process owns the TCP socket bound at 127.0.0.1:`localPort` talking to `peerPort` (Linux /proc). */
export function ownerOfLocalPort(localPort, peerPort) {
  const hex = (n) => n.toString(16).toUpperCase().padStart(4, "0");
  let inode = null;
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try {
      text = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length < 10) continue;
      const lp = c[1].split(":")[1];
      const rp = c[2].split(":")[1];
      if (lp === hex(localPort) && (peerPort == null || rp === hex(peerPort))) {
        inode = c[9];
        break;
      }
    }
    if (inode) break;
  }
  if (!inode || inode === "0") return null;
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    let fds = [];
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        if (fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === `socket:[${inode}]`) {
          return { pid: Number(pid), cmdline: fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim() };
        }
      } catch {
        /* gone */
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------ Xray as the far side */

/** Key pair from `xray wg` (WireGuard, standard base64). */
export function wgKeys(xrayBin) {
  const out = execFileSync(xrayBin, ["wg"], { encoding: "utf8" });
  const priv = /PrivateKey:\s*(\S+)/.exec(out)?.[1];
  const pub = /PublicKey\):\s*(\S+)|PublicKey:\s*(\S+)/.exec(out);
  return { privateKey: priv, publicKey: pub?.[1] ?? pub?.[2] };
}

/**
 * An Xray server standing in for a VPS: VMess (TCP), VLESS (WebSocket),
 * Trojan (TLS, pinned), Shadowsocks (AEAD) and WireGuard inbounds on
 * 127.0.0.1. Its routing plays the internet: *.camou.test and 10.66.0.80 go to
 * the web server, ip-api.com to the fake ip-api, 10.66.0.53:53 to the DNS
 * server, 127.0.0.1 (STUN) as it is, the exit-IP lookup hosts to the real
 * internet, anything else is dropped. Local traffic leaves from EGRESS.
 * With `hysteria`, also a Hysteria2 inbound (QUIC, TLS with the test
 * certificate, salamander obfuscation, a user:password login) listening on
 * three UDP ports in a row, for port hopping.
 * Returns the share links and a WireGuard client config for the app.
 */
export async function startXrayServer({ xrayBin, dir, web, ipApi, dns: dnsServer, certs, internet = true, lookups = null, localIps = [], hysteria = false }) {
  fs.mkdirSync(dir, { recursive: true });
  const uuid = crypto.randomUUID();
  const ports = {};
  for (const k of ["vmess", "vless", "trojan", "ss"]) ports[k] = await freeTcpPort();
  ports.wg = await freeUdpPort();
  const server = wgKeys(xrayBin);
  const client = wgKeys(xrayBin);
  const trojanPass = `tr-${crypto.randomBytes(6).toString("hex")}`;
  const ALLOW = [{ action: "allow" }];
  const ssPass = `ss-${crypto.randomBytes(6).toString("hex")}`;
  const hy = hysteria ? { port: await freeUdpRange(3), auth: `hy-user:${crypto.randomBytes(6).toString("hex")}@x`, obfs: `ob+${crypto.randomBytes(6).toString("hex")}` } : null;
  if (hy) ports.hy2 = hy.port;
  const config = {
    log: { loglevel: "warning" },
    inbounds: [
      { tag: "vmess", listen: "127.0.0.1", port: ports.vmess, protocol: "vmess", settings: { clients: [{ id: uuid }] }, sniffing: { enabled: false } },
      { tag: "vless", listen: "127.0.0.1", port: ports.vless, protocol: "vless", settings: { clients: [{ id: uuid }], decryption: "none" }, streamSettings: { network: "ws", wsSettings: { path: "/vl" } } },
      {
        tag: "trojan",
        listen: "127.0.0.1",
        port: ports.trojan,
        protocol: "trojan",
        settings: { clients: [{ password: trojanPass }] },
        streamSettings: { network: "tcp", security: "tls", tlsSettings: { certificates: [{ certificateFile: certs.certFile, keyFile: certs.keyFile }] } },
      },
      { tag: "ss", listen: "127.0.0.1", port: ports.ss, protocol: "shadowsocks", settings: { method: "aes-256-gcm", password: ssPass, network: "tcp,udp" } },
      { tag: "wg", listen: "127.0.0.1", port: ports.wg, protocol: "wireguard", settings: { secretKey: server.privateKey, peers: [{ publicKey: client.publicKey, allowedIPs: ["10.66.0.2/32"] }], mtu: 1420 } },
      ...(hy
        ? [
            {
              tag: "hy2",
              listen: "127.0.0.1",
              port: `${hy.port}-${hy.port + 2}`,
              protocol: "hysteria",
              settings: { version: 2, users: [{ auth: hy.auth }] },
              streamSettings: {
                network: "hysteria",
                hysteriaSettings: { version: 2 },
                security: "tls",
                tlsSettings: { certificates: [{ certificateFile: certs.certFile, keyFile: certs.keyFile }] },
                finalmask: { udp: [{ type: "salamander", settings: { password: hy.obfs } }] },
              },
            },
          ]
        : []),
    ],
    outbounds: [
      { tag: "block", protocol: "blackhole" },
      // Xray 26's freedom refuses private and loopback targets unless a final rule allows them.
      { tag: "web", protocol: "freedom", settings: { redirect: `127.0.0.1:${web.port}`, finalRules: ALLOW }, sendThrough: EGRESS },
      ...(ipApi ? [{ tag: "ipapi", protocol: "freedom", settings: { redirect: `127.0.0.1:${ipApi.port}`, finalRules: ALLOW }, sendThrough: EGRESS }] : []),
      ...(dnsServer ? [{ tag: "dns", protocol: "freedom", settings: { redirect: `127.0.0.1:${dnsServer.port}`, finalRules: ALLOW }, sendThrough: EGRESS }] : []),
      ...(lookups ? [{ tag: "lookups", protocol: "freedom", settings: { redirect: `127.0.0.1:${lookups.port}`, finalRules: ALLOW }, sendThrough: EGRESS }] : []),
      { tag: "local", protocol: "freedom", settings: { finalRules: ALLOW }, sendThrough: EGRESS },
      { tag: "direct", protocol: "freedom" },
    ],
    routing: {
      domainStrategy: "AsIs",
      rules: [
        { type: "field", domain: [`domain:${TEST_DOMAIN}`], outboundTag: "web" },
        { type: "field", ip: ["10.66.0.80"], outboundTag: "web" },
        ...(ipApi ? [{ type: "field", domain: ["full:ip-api.com"], outboundTag: "ipapi" }, { type: "field", ip: ["10.66.0.81"], outboundTag: "ipapi" }] : []),
        ...(lookups ? [{ type: "field", domain: lookups.hosts.map((h) => `full:${h}`), port: "443", outboundTag: "lookups" }, { type: "field", ip: ["10.66.0.82"], port: "443", outboundTag: "lookups" }] : []),
        ...(dnsServer ? [{ type: "field", ip: ["10.66.0.53"], port: "53", outboundTag: "dns" }] : []),
        { type: "field", ip: ["127.0.0.1", ...localIps], outboundTag: "local" },
        ...(internet ? [{ type: "field", domain: LOOKUP_HOSTS.map((h) => `full:${h}`), outboundTag: "direct" }] : []),
        { type: "field", network: "tcp,udp", outboundTag: "block" },
      ],
    },
  };
  const file = path.join(dir, "server.json");
  fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  const proc = await runServer(xrayBin, ["run", "-c", file], { cwd: dir, tcpPort: ports.trojan, label: "xray server" });
  const vmess = `vmess://${Buffer.from(JSON.stringify({ v: "2", ps: "Local VMess", add: "127.0.0.1", port: String(ports.vmess), id: uuid, aid: "0", scy: "auto", net: "tcp", type: "none", tls: "" })).toString("base64")}`;
  const links = {
    vmess,
    vless: `vless://${uuid}@127.0.0.1:${ports.vless}?type=ws&path=%2Fvl&security=none&encryption=none#Local%20VLESS`,
    trojan: `trojan://${trojanPass}@127.0.0.1:${ports.trojan}?security=tls&sni=camou.test&pcs=${certs.leafSha256}#Local%20Trojan`,
    ss: `ss://${Buffer.from(`aes-256-gcm:${ssPass}`).toString("base64url")}@127.0.0.1:${ports.ss}#Local%20SS`,
  };
  if (hy) {
    // The pin as Hysteria apps write it (colon-separated, upper case); insecure=1 is there too, as many links have it.
    const pin = certs.leafSha256.toUpperCase().match(/../g).join(":");
    const q = `sni=camou.test&obfs=salamander&obfs-password=${encodeURIComponent(hy.obfs)}&pinSHA256=${pin}&insecure=1`;
    links.hysteria2 = `hysteria2://${encodeURIComponent(hy.auth)}@127.0.0.1:${hy.port}/?${q}#Local%20Hysteria2`;
    links.hy2hop = `hy2://${encodeURIComponent(hy.auth)}@127.0.0.1:${hy.port}-${hy.port + 2}/?${q}&hop-interval=5#Local%20HY2%20Hop`;
  }
  const wireguard = [
    "[Interface]",
    `PrivateKey = ${client.privateKey}`,
    "Address = 10.66.0.2/32",
    ...(dnsServer ? ["DNS = 10.66.0.53"] : []),
    "MTU = 1420",
    "",
    "[Peer]",
    `PublicKey = ${server.publicKey}`,
    `Endpoint = 127.0.0.1:${ports.wg}`,
    "AllowedIPs = 0.0.0.0/0",
    "PersistentKeepalive = 15",
    "",
  ].join("\n");
  return { ports, links, wireguard, uuid, output: proc.output, stop: proc.stop };
}

/** What the DNS server inside the WireGuard tunnel answers (startXrayServer's routing knows these addresses). */
export function tunnelDnsAnswer(name) {
  const n = String(name).toLowerCase();
  if (isTestHost(n)) return ["10.66.0.80"];
  if (n === "ip-api.com") return ["10.66.0.81"];
  if (FAKE_INTERNET_HOSTS.includes(n)) return ["10.66.0.82"];
  return null;
}

/* ------------------------------------------------------------ AmneziaWG */

/** AmneziaWG obfuscation keys, the same on both ends. */
export const AWG_KEYS = { Jc: 4, Jmin: 40, Jmax: 70, S1: 15, S2: 25, H1: 1234567, H2: 2345678, H3: 3456789, H4: 4567890 };

/**
 * An AmneziaWG peer standing in for the VPN server: wireproxy-awg (no root)
 * listening on a UDP port of 127.0.0.1, inside the tunnel at 10.77.0.1, where
 * port 80 is the web server. It has no way out to anywhere else. Returns the
 * client config for the app (an awg-quick .conf).
 */
export async function startAwgServer({ wireproxyBin, xrayBin, dir, web }) {
  fs.mkdirSync(dir, { recursive: true });
  const server = wgKeys(xrayBin);
  const client = wgKeys(xrayBin);
  const udp = await freeUdpPort();
  const awg = Object.entries(AWG_KEYS).map(([k, v]) => `${k} = ${v}`);
  const file = path.join(dir, "awg-server.conf");
  fs.writeFileSync(
    file,
    ["[Interface]", `PrivateKey = ${server.privateKey}`, "Address = 10.77.0.1/32", `ListenPort = ${udp}`, ...awg, "", "[Peer]", `PublicKey = ${client.publicKey}`, "AllowedIPs = 10.77.0.2/32", "", "[TCPServerTunnel]", "ListenPort = 80", `Target = 127.0.0.1:${web.port}`, ""].join("\n"),
    { mode: 0o600 },
  );
  const proc = await runServer(wireproxyBin, ["-c", file], { cwd: dir, udpOnly: true, label: "AmneziaWG server" });
  const config = ["[Interface]", `PrivateKey = ${client.privateKey}`, "Address = 10.77.0.2/32", ...awg, "", "[Peer]", `PublicKey = ${server.publicKey}`, `Endpoint = 127.0.0.1:${udp}`, "AllowedIPs = 10.77.0.0/24", "PersistentKeepalive = 10", ""].join("\n");
  return { address: "10.77.0.1", port: udp, config, output: proc.output, stop: proc.stop };
}
