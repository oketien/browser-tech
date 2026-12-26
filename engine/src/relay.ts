/**
 * A proxy on 127.0.0.1 for each running profile, between the browser and the
 * profile's real proxy. The browser speaks plain HTTP proxy to it (CONNECT
 * for https), with a random password so other programs on the machine cannot
 * use it; it reaches the target through the upstream: HTTP, HTTPS, SOCKS4a
 * or SOCKS5 (with a password, which Chromium cannot do itself), handing over
 * host names so DNS happens at the proxy. It also lets the upstream change
 * while the browser runs (rotation) and counts every byte.
 */
import { randomBytes } from "node:crypto";
import * as dgram from "node:dgram";
import { lookup } from "node:dns/promises";
import * as net from "node:net";
import * as tls from "node:tls";
import { log } from "./rpc.js";

export type UpstreamKind = "http" | "https" | "socks4" | "socks5" | "direct";

export interface Upstream {
  kind: UpstreamKind;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

interface Relay {
  id: string;
  server: net.Server;
  port: number;
  auth: string;
  username: string;
  password: string;
  /** Accept SOCKS5 without a login (Camoucat 159 cannot send one). */
  socksNoAuth: boolean;
  /** Turn UDP replies from a host name into a stand-in IPv4 (Camoucat 159 reads only addresses). */
  udpNamesAsIp: boolean;
  /** Hosts that go straight out instead of through the upstream (the profile's bypass list). */
  bypass: ((host: string, port: number) => boolean) | null;
  upstream: Upstream;
  up: number;
  down: number;
  failures: number;
  lastError: string | null;
  /** The upstream refused the login: every connection through it will fail the same way. */
  loginRefused: boolean;
  sockets: Set<net.Socket>;
}

const relays = new Map<string, Relay>();
const HEAD_LIMIT = 64 * 1024;
const CONNECT_TIMEOUT_MS = 20_000;
const DIRECT: Upstream = { kind: "direct", host: "", port: 0 };

/** The upstream refused the username or password (HTTP 407, SOCKS5 login). */
export class LoginRefused extends Error {}

/* ------------------------------------------------------------ upstream */

export function upstreamOf(v: unknown): Upstream | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const kind = String(o.kind ?? "").toLowerCase();
  if (!["http", "https", "socks4", "socks5", "direct"].includes(kind)) return null;
  if (kind === "direct") return { kind: "direct", host: "", port: 0 };
  const host = String(o.host ?? "").trim().replace(/^\[|\]$/g, "");
  const port = Number(o.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    kind: kind as UpstreamKind,
    host,
    port,
    username: typeof o.username === "string" ? o.username : "",
    password: typeof o.password === "string" ? o.password : "",
  };
}

function withTimeout<T>(ms: number, what: string, run: (ok: (v: T) => void, fail: (e: Error) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    run(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Reads from a socket until `enough` says how many bytes the reply took. */
function readReply(socket: net.Socket, enough: (buf: Buffer) => number | null): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > HEAD_LIMIT) return done(new Error("the proxy sent too much"));
      const n = enough(buf);
      if (n === null) return;
      socket.off("data", onData);
      socket.off("error", done);
      socket.off("close", onClose);
      const rest = buf.subarray(n);
      if (rest.length) socket.unshift(rest);
      resolve(buf.subarray(0, n));
    };
    const onClose = () => done(new Error("the proxy closed the connection"));
    const done = (e: Error) => {
      socket.off("data", onData);
      socket.off("close", onClose);
      reject(e);
    };
    socket.on("data", onData);
    socket.once("error", done);
    socket.once("close", onClose);
  });
}

function tcp(host: string, port: number, track?: (s: net.Socket) => void): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    track?.(s);
    s.once("connect", () => {
      s.off("error", reject);
      resolve(s);
    });
    s.once("error", reject);
  });
}

async function viaHttp(u: Upstream, host: string, port: number): Promise<net.Socket> {
  let s: net.Socket = await tcp(u.host, u.port);
  if (u.kind === "https") {
    s = await new Promise<net.Socket>((resolve, reject) => {
      const t = tls.connect({ socket: s, servername: net.isIP(u.host) ? undefined : u.host }, () => resolve(t));
      t.once("error", reject);
    });
  }
  const target = net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
  const auth = u.username ? `Proxy-Authorization: Basic ${Buffer.from(`${u.username}:${u.password ?? ""}`).toString("base64")}\r\n` : "";
  s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
  const head = await readReply(s, (b) => {
    const i = b.indexOf("\r\n\r\n");
    return i < 0 ? null : i + 4;
  });
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.toString("latin1"));
  if (!status || status[1] !== "200") {
    s.destroy();
    if (status?.[1] === "407") throw new LoginRefused("the proxy refused the login (407)");
    throw new Error(`the proxy refused the connection (${status?.[1] ?? "bad reply"})`);
  }
  return s;
}

/** The SOCKS5 address field (ATYP and address) for a host. */
function socksAddr(host: string): Buffer {
  if (net.isIPv4(host)) return Buffer.from([1, ...host.split(".").map(Number)]);
  if (net.isIPv6(host)) {
    const full = expandV6(host);
    return Buffer.concat([Buffer.from([4]), Buffer.from(full.split(":").flatMap((h) => [parseInt(h, 16) >> 8, parseInt(h, 16) & 255]))]);
  }
  const name = Buffer.from(host);
  return Buffer.concat([Buffer.from([3, name.length]), name]);
}

/** Reads ATYP+address+port at `at`; null when `b` is still short. */
function readSocksAddr(b: Buffer, at: number): { host: string; port: number; end: number } | null {
  if (b.length <= at) return null;
  const t = b[at];
  let host: string;
  let end: number;
  if (t === 1) {
    end = at + 5;
    if (b.length < end + 2) return null;
    host = [...b.subarray(at + 1, end)].join(".");
  } else if (t === 4) {
    end = at + 17;
    if (b.length < end + 2) return null;
    const parts: string[] = [];
    for (let i = 0; i < 8; i++) parts.push(b.readUInt16BE(at + 1 + i * 2).toString(16));
    host = parts.join(":");
  } else if (t === 3) {
    if (b.length < at + 2) return null;
    end = at + 2 + b[at + 1];
    if (b.length < end + 2) return null;
    host = b.subarray(at + 2, end).toString("latin1");
  } else {
    // An address type no proxy should send: the rest is unusable, not a crash.
    return { host: "", port: 0, end: b.length };
  }
  return { host, port: b.readUInt16BE(end), end: end + 2 };
}

/** Greets and logs in to a SOCKS5 proxy and sends one command (1 CONNECT, 3 UDP ASSOCIATE). */
async function socks5Command(
  u: Upstream,
  cmd: 1 | 3,
  host: string,
  port: number,
  track?: (s: net.Socket) => void,
): Promise<{ socket: net.Socket; bind: { host: string; port: number } }> {
  const s = await tcp(u.host, u.port, track);
  try {
    s.write(Buffer.from(u.username ? [5, 2, 0, 2] : [5, 1, 0]));
    const hello = await readReply(s, (b) => (b.length >= 2 ? 2 : null));
    if (hello[0] !== 5) throw new Error("not a SOCKS5 proxy");
    if (hello[1] === 2) {
      const user = Buffer.from(u.username ?? "");
      const pass = Buffer.from(u.password ?? "");
      s.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
      const r = await readReply(s, (b) => (b.length >= 2 ? 2 : null));
      if (r[1] !== 0) throw new LoginRefused("the proxy refused the login");
    } else if (hello[1] !== 0) {
      if (!u.username) throw new LoginRefused("the proxy wants a login");
      throw new Error("the proxy offers no login method this app speaks");
    }
    s.write(Buffer.concat([Buffer.from([5, cmd, 0]), socksAddr(host), Buffer.from([port >> 8, port & 255])]));
    const reply = await readReply(s, (b) => (b.length >= 2 && b[1] !== 0 ? b.length : readSocksAddr(b, 3)?.end ?? null));
    if (reply[1] !== 0) {
      throw new Error(cmd === 1 ? `the proxy could not reach ${host}:${port} (SOCKS code ${reply[1]})` : `the proxy does not relay UDP (SOCKS code ${reply[1]})`);
    }
    const bind = readSocksAddr(reply, 3) as { host: string; port: number };
    return { socket: s, bind };
  } catch (e) {
    s.destroy();
    throw e;
  }
}

async function viaSocks5(u: Upstream, host: string, port: number): Promise<net.Socket> {
  return (await socks5Command(u, 1, host, port)).socket;
}

function expandV6(ip: string): string {
  const [a, b = ""] = ip.split("::");
  const left = a ? a.split(":") : [];
  const right = b ? b.split(":") : [];
  const fill = Array(8 - left.length - right.length).fill("0");
  return [...left, ...(ip.includes("::") ? fill : []), ...right].map((h) => h || "0").join(":");
}

async function viaSocks4(u: Upstream, host: string, port: number): Promise<net.Socket> {
  const s = await tcp(u.host, u.port);
  try {
    const user = Buffer.from(u.username ?? "");
    // SOCKS4a: 0.0.0.1 and the name after the user id; the proxy resolves it.
    const ip4 = net.isIPv4(host) ? host.split(".").map(Number) : [0, 0, 0, 1];
    const parts = [Buffer.from([4, 1, port >> 8, port & 255, ...ip4]), user, Buffer.from([0])];
    if (!net.isIPv4(host)) parts.push(Buffer.from(host), Buffer.from([0]));
    s.write(Buffer.concat(parts));
    const reply = await readReply(s, (b) => (b.length >= 8 ? 8 : null));
    if (reply[1] !== 90) throw new Error(`the proxy refused the connection (SOCKS4 code ${reply[1]})`);
    return s;
  } catch (e) {
    s.destroy();
    throw e;
  }
}

/** A stream to host:port through the upstream. */
export function connect(u: Upstream, host: string, port: number, timeoutMs = CONNECT_TIMEOUT_MS): Promise<net.Socket> {
  const run = () => {
    switch (u.kind) {
      case "direct":
        return tcp(host, port);
      case "http":
      case "https":
        return viaHttp(u, host, port);
      case "socks5":
        return viaSocks5(u, host, port);
      case "socks4":
        return viaSocks4(u, host, port);
    }
  };
  const pending = run();
  return withTimeout<net.Socket>(timeoutMs, "connecting through the proxy", (ok, fail) => void pending.then(ok, fail)).catch((e: unknown) => {
    // A connection that comes up after the wait is nobody's: close it, or it
    // holds a slot at the proxy until the far end gives up.
    void pending.then((sock) => sock.destroy(), () => undefined);
    throw e;
  });
}

/* ------------------------------------------------------------ bypass list */

/**
 * The profile's bypass list as Chromium reads it: "example.com" is that host
 * only, "*.example.com" and ".example.com" its subdomains, another "*" any
 * characters; an IP is that address; ":port" limits an entry to one port.
 */
export function bypassMatcher(list: string[]): (host: string, port: number) => boolean {
  const rules = list.flatMap((raw) => {
    let entry = raw.trim().toLowerCase();
    if (!entry) return [];
    let port: number | null = null;
    // A port after a name, an IPv4 or a bracketed IPv6; a bare IPv6 has none.
    const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(entry);
    if (m) {
      entry = m[1];
      port = Number(m[2]);
    }
    entry = entry.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (entry.startsWith(".")) entry = `*${entry}`;
    if (!entry || entry === "*") return [];
    const re = entry.includes("*") ? new RegExp(`^${entry.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`) : null;
    return [{ entry, re, port }];
  });
  return (host, port) => {
    const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    return rules.some((r) => (r.port === null || r.port === port) && (r.re ? r.re.test(h) : r.entry === h));
  };
}

/* ------------------------------------------------------------ the local side */

interface Head {
  method: string;
  target: string;
  version: string;
  headers: [string, string][];
  raw: Buffer;
}

function parseHead(raw: Buffer): Head | null {
  const text = raw.toString("latin1");
  const lines = text.split("\r\n");
  const m = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(lines[0] ?? "");
  if (!m) return null;
  const headers: [string, string][] = [];
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const i = line.indexOf(":");
    if (i > 0) headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
  }
  return { method: m[1], target: m[2], version: m[3], headers, raw };
}

function header(h: Head, name: string): string | undefined {
  return h.headers.find(([k]) => k.toLowerCase() === name)?.[1];
}

function splitHostPort(s: string, defPort: number): [string, number] | null {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) ?? /^([^:]+)(?::(\d+))?$/.exec(s);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : defPort;
  return port > 0 && port < 65536 ? [m[1], port] : null;
}

function pipe(r: Relay, client: net.Socket, remote: net.Socket) {
  // The browser gave up while the far end was being reached (Firefox opens a
  // second connection when the first is slow and closes the loser): its
  // "close" has fired already, so nothing below would ever close `remote`.
  if (client.destroyed) {
    remote.destroy();
    return;
  }
  r.sockets.add(remote);
  client.on("data", (d: Buffer) => (r.up += d.length));
  remote.on("data", (d: Buffer) => (r.down += d.length));
  client.pipe(remote);
  remote.pipe(client);
  const end = () => {
    client.destroy();
    remote.destroy();
    r.sockets.delete(remote);
  };
  client.on("close", end);
  remote.on("close", end);
  client.on("error", end);
  remote.on("error", end);
}

function fail(client: net.Socket, status: string, extra = "") {
  client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`);
}

/** Notes why a connection through the upstream failed, for the traffic view and a failed launch. */
function failed(r: Relay, u: Upstream, e: unknown) {
  // A bypassed host that cannot be reached says nothing about the proxy.
  if (u === DIRECT) return;
  r.failures++;
  r.lastError = e instanceof Error ? e.message : String(e);
  if (e instanceof LoginRefused) r.loginRefused = true;
}

/** Where a connection to host:port goes: straight out when the bypass list has the host. */
function upstreamFor(r: Relay, host: string, port: number): Upstream {
  return r.bypass?.(host, port) ? DIRECT : r.upstream;
}

async function handle(r: Relay, client: net.Socket, head: Head, rest: Buffer) {
  if (header(head, "proxy-authorization") !== r.auth) {
    fail(client, "407 Proxy Authentication Required", 'Proxy-Authenticate: Basic realm="camou"\r\n');
    return;
  }
  if (head.method === "CONNECT") {
    const hp = splitHostPort(head.target, 443);
    if (!hp) return fail(client, "400 Bad Request");
    const u = upstreamFor(r, hp[0], hp[1]);
    let remote: net.Socket;
    try {
      remote = await connect(u, hp[0], hp[1]);
    } catch (e) {
      failed(r, u, e);
      return fail(client, "502 Bad Gateway");
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (rest.length) remote.write(rest);
    pipe(r, client, remote);
    return;
  }
  // Plain http:// in absolute form.
  let url: URL;
  try {
    url = new URL(head.target);
  } catch {
    return fail(client, "400 Bad Request");
  }
  if (url.protocol !== "http:") return fail(client, "400 Bad Request");
  const u = upstreamFor(r, url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || 80));
  const keep = head.headers.filter(([k]) => !/^proxy-(authorization|connection)$/i.test(k) && !/^connection$/i.test(k));
  let remote: net.Socket;
  let line: string;
  try {
    if (u.kind === "http" || u.kind === "https") {
      // The upstream is an HTTP proxy too: hand it the request as is, with its login.
      remote = await (async () => {
        let s: net.Socket = await tcp(u.host, u.port);
        if (u.kind === "https") {
          s = await new Promise<net.Socket>((resolve, reject) => {
            const t = tls.connect({ socket: s, servername: net.isIP(u.host) ? undefined : u.host }, () => resolve(t));
            t.once("error", reject);
          });
        }
        return s;
      })();
      if (u.username) keep.push(["Proxy-Authorization", `Basic ${Buffer.from(`${u.username}:${u.password ?? ""}`).toString("base64")}`]);
      line = `${head.method} ${url.href} ${head.version}`;
    } else {
      remote = await connect(u, url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || 80));
      line = `${head.method} ${url.pathname}${url.search} ${head.version}`;
    }
  } catch (e) {
    failed(r, u, e);
    return fail(client, "502 Bad Gateway");
  }
  // One request per connection: the next may be for another host.
  keep.push(["Connection", "close"]);
  remote.write(`${line}\r\n${keep.map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
  if (rest.length) remote.write(rest);
  pipe(r, client, remote);
}

function accept(r: Relay, client: net.Socket) {
  r.sockets.add(client);
  client.on("close", () => r.sockets.delete(client));
  client.on("error", () => client.destroy());
  let buf = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf[0] === 5) {
      client.off("data", onData);
      client.unshift(buf);
      void socksServe(r, client).catch(() => client.destroy());
      return;
    }
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) {
      if (buf.length > HEAD_LIMIT) client.destroy();
      return;
    }
    client.off("data", onData);
    client.pause();
    const head = parseHead(buf.subarray(0, end + 4));
    if (!head) return fail(client, "400 Bad Request");
    const rest = buf.subarray(end + 4);
    void handle(r, client, head, rest).finally(() => client.resume());
  };
  client.on("data", onData);
}

/* ------------------------------------------------------------ SOCKS5 side */

function socksReply(client: net.Socket, code: number, host = "0.0.0.0", port = 0) {
  client.write(Buffer.concat([Buffer.from([5, code, 0]), socksAddr(host), Buffer.from([port >> 8, port & 255])]));
}

/** SOCKS5 from the browser: CONNECT, and UDP ASSOCIATE when the upstream relays UDP. */
async function socksServe(r: Relay, client: net.Socket) {
  const hello = await readReply(client, (b) => (b.length >= 2 && b.length >= 2 + b[1] ? 2 + b[1] : null));
  const methods = [...hello.subarray(2)];
  if (methods.includes(2) && !(r.socksNoAuth && methods.includes(0))) {
    client.write(Buffer.from([5, 2]));
    const a = await readReply(client, (b) => {
      if (b.length < 2 || b.length < 3 + b[1]) return null;
      const n = 3 + b[1] + b[2 + b[1]];
      return b.length >= n ? n : null;
    });
    const user = a.subarray(2, 2 + a[1]).toString();
    const pass = a.subarray(3 + a[1], 3 + a[1] + a[2 + a[1]]).toString();
    const ok = user === r.username && pass === r.password;
    client.write(Buffer.from([1, ok ? 0 : 1]));
    if (!ok) return void client.end();
  } else if (r.socksNoAuth && methods.includes(0)) {
    client.write(Buffer.from([5, 0]));
  } else {
    client.write(Buffer.from([5, 0xff]));
    return void client.end();
  }
  const req = await readReply(client, (b) => (b.length < 4 ? null : (readSocksAddr(b, 3)?.end ?? null)));
  const cmd = req[1];
  const dst = readSocksAddr(req, 3) as { host: string; port: number };
  if (cmd === 1) {
    if (!dst.host || !dst.port) return void (socksReply(client, 8), client.end());
    const u = upstreamFor(r, dst.host, dst.port);
    let remote: net.Socket;
    try {
      remote = await connect(u, dst.host, dst.port);
    } catch (e) {
      failed(r, u, e);
      socksReply(client, 5);
      return void client.end();
    }
    socksReply(client, 0);
    pipe(r, client, remote);
    return;
  }
  if (cmd === 3) return udpAssociate(r, client);
  socksReply(client, 7);
  client.end();
}

/**
 * A proxy may answer a datagram sent to a host name with that name (RFC 1928
 * allows it; Xray does). A browser that reads only addresses drops such an
 * answer, so each name gets a stand-in from 198.18.0.0/15 (reserved for
 * benchmarks, as fake-DNS proxies use it), turned back into the name on the
 * way out: the proxy still resolves every name, this machine none.
 */
class StandIns {
  private byName = new Map<string, number>();
  private byIp = new Map<number, Buffer>();

  toIp(msg: Buffer): Buffer {
    const end = 5 + msg[4];
    if (msg.length < end + 2) return msg;
    const name = msg.subarray(5, end);
    let ip = this.byName.get(name.toString("latin1"));
    if (ip === undefined) {
      if (this.byName.size >= 0x1fffe) return msg;
      ip = (198 << 24 >>> 0) + (18 << 16) + this.byName.size + 1;
      this.byName.set(name.toString("latin1"), ip);
      this.byIp.set(ip, Buffer.from(name));
    }
    const head = Buffer.alloc(10);
    head.writeUInt32BE(ip, 4);
    head[3] = 1;
    msg.copy(head, 8, end, end + 2);
    return Buffer.concat([head, msg.subarray(end + 2)]);
  }

  toName(msg: Buffer): Buffer | null {
    if (msg[3] !== 1) return null;
    const name = this.byIp.get(msg.readUInt32BE(4));
    if (!name) return null;
    return Buffer.concat([Buffer.from([0, 0, 0, 3, name.length]), name, msg.subarray(8)]);
  }
}

const PRIVATE = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0$|::$|::1$|f[cd]|fe80)/i;

export interface UdpAssociation {
  /** The control connection: the association lives as long as it does. */
  ctl: net.Socket;
  /** Where datagrams for the proxy go. */
  address: string;
  port: number;
  family: 4 | 6;
}

/** The address resolving the relay's host failed for (the caller answers SOCKS code 4). */
class RelayUnreachable extends Error {}

/** Asks a SOCKS5 upstream for UDP ASSOCIATE and finds where its relay listens. */
export async function udpAssociation(u: Upstream, timeoutMs = CONNECT_TIMEOUT_MS): Promise<UdpAssociation> {
  // A proxy that takes the connection and never answers must not hold the
  // caller forever, nor keep the connection open after the wait.
  let sock: net.Socket | null = null;
  const pending = socks5Command(u, 3, "0.0.0.0", 0, (s) => (sock = s));
  const { socket: ctl, bind } = await withTimeout<Awaited<typeof pending>>(timeoutMs, "asking the proxy for UDP", (ok, fail) => void pending.then(ok, fail)).catch(
    (e: unknown) => {
      (sock as net.Socket | null)?.destroy();
      throw e;
    },
  );
  // An unspecified address means "where you reached me" (RFC 1928); a proxy
  // behind NAT may answer one of its own network: both mean the proxy's host.
  const unspecified = !bind.host || bind.host === "0.0.0.0" || /^[0:]+$/.test(bind.host);
  const relayHost = unspecified || (PRIVATE.test(bind.host) && !PRIVATE.test(u.host)) ? u.host : bind.host;
  try {
    const target = await lookup(relayHost);
    return { ctl, address: target.address, port: bind.port, family: target.family === 6 ? 6 : 4 };
  } catch {
    ctl.destroy();
    throw new RelayUnreachable(`the proxy's UDP relay ${relayHost} cannot be found`);
  }
}

/** The SOCKS5 UDP header (RSV, FRAG 0, address) before a datagram for host:port. */
export function udpHeader(host: string, port: number): Buffer {
  return Buffer.concat([Buffer.from([0, 0, 0]), socksAddr(host), Buffer.from([port >> 8, port & 255])]);
}

/** A datagram from a SOCKS5 relay: where it came from and its payload; null when it is not one. */
export function udpUnwrap(msg: Buffer): { host: string; port: number; data: Buffer } | null {
  if (msg.length < 10 || msg[2] !== 0) return null;
  const a = readSocksAddr(msg, 3);
  if (!a || !a.host) return null;
  return { host: a.host, port: a.port, data: msg.subarray(a.end) };
}

/**
 * Relays the browser's UDP to the upstream SOCKS5's UDP relay, datagrams
 * unchanged (both ends frame them the same way). Without one, UDP is refused
 * and nothing leaves this machine: the page sees a network that drops UDP.
 */
async function udpAssociate(r: Relay, client: net.Socket) {
  const u = r.upstream;
  if (u.kind !== "socks5") {
    socksReply(client, 7);
    return void client.end();
  }
  let ctl: net.Socket;
  let bind: { port: number };
  let target: { address: string; family: number };
  try {
    const a = await udpAssociation(u);
    ctl = a.ctl;
    bind = { port: a.port };
    target = { address: a.address, family: a.family };
  } catch (e) {
    socksReply(client, e instanceof RelayUnreachable ? 4 : 1);
    if (!(e instanceof RelayUnreachable)) failed(r, u, e);
    return void client.end();
  }
  const local = dgram.createSocket("udp4");
  const remote = dgram.createSocket(target.family === 6 ? "udp6" : "udp4");
  await new Promise<void>((resolve) => local.bind(0, "127.0.0.1", () => resolve()));
  let peer: { address: string; port: number } | null = null;
  const names = r.udpNamesAsIp ? new StandIns() : null;
  local.on("message", (msg, from) => {
    // Only the browser on this machine, one socket, unfragmented datagrams.
    if (from.address !== "127.0.0.1" || msg.length < 10 || msg[2] !== 0) return;
    if (!peer) peer = { address: from.address, port: from.port };
    else if (peer.port !== from.port) return;
    const out = names?.toName(msg) ?? msg;
    r.up += out.length;
    remote.send(out, bind.port, target.address);
  });
  remote.on("message", (msg, from) => {
    if (!peer || from.address !== target.address || from.port !== bind.port) return;
    const back = names && msg.length > 5 && msg[3] === 3 ? names.toIp(msg) : msg;
    r.down += msg.length;
    local.send(back, peer.port, peer.address);
  });
  local.on("error", () => end());
  remote.on("error", () => end());
  r.sockets.add(ctl);
  let closed = false;
  const end = () => {
    if (closed) return;
    closed = true;
    r.sockets.delete(ctl);
    ctl.destroy();
    client.destroy();
    local.close();
    remote.close();
  };
  ctl.on("close", end);
  ctl.on("error", end);
  client.on("close", end);
  client.on("error", end);
  // The association lives as long as the control connection; nothing more arrives on it.
  client.resume();
  ctl.resume();
  socksReply(client, 0, "127.0.0.1", (local.address() as net.AddressInfo).port);
}

/* ------------------------------------------------------------ API */

export interface RelayInfo {
  /** The same port speaks HTTP proxy and SOCKS5. */
  server: string;
  socksServer: string;
  username: string;
  password: string;
}

/** Starts the profile's relay; the browser gets its address and login. */
export async function start(id: string, upstream: Upstream, opts: { socksNoAuth?: boolean; udpNamesAsIp?: boolean; bypass?: string[] } = {}): Promise<RelayInfo> {
  await stop(id);
  const username = "camou";
  const password = randomBytes(18).toString("base64url");
  const server = net.createServer();
  const r: Relay = {
    id,
    server,
    port: 0,
    auth: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
    username,
    password,
    socksNoAuth: opts.socksNoAuth === true,
    udpNamesAsIp: opts.udpNamesAsIp === true,
    bypass: opts.bypass?.length ? bypassMatcher(opts.bypass) : null,
    upstream,
    up: 0,
    down: 0,
    failures: 0,
    lastError: null,
    loginRefused: false,
    sockets: new Set(),
  };
  server.on("connection", (c) => accept(r, c));
  server.maxConnections = 2000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  r.port = (server.address() as net.AddressInfo).port;
  relays.set(id, r);
  return { server: `http://127.0.0.1:${r.port}`, socksServer: `socks5://127.0.0.1:${r.port}`, username, password };
}

/** New connections go through `upstream`; with `drop`, open ones are closed so the change applies now. */
export function setUpstream(id: string, upstream: Upstream, drop = false) {
  const r = relays.get(id);
  if (!r) return false;
  r.upstream = upstream;
  r.failures = 0;
  r.lastError = null;
  r.loginRefused = false;
  if (drop) for (const s of r.sockets) s.destroy();
  log("info", `profile ${id.slice(0, 8)}: proxy changed to ${upstream.kind}://${upstream.host}:${upstream.port}`);
  return true;
}

/** Closes the open connections: the browser reconnects, through the current exit. */
export function dropConnections(id: string) {
  const r = relays.get(id);
  if (r) for (const sock of r.sockets) sock.destroy();
}

export function stats(id: string) {
  const r = relays.get(id);
  if (!r) return null;
  return { up: r.up, down: r.down, failures: r.failures, lastError: r.lastError, loginRefused: r.loginRefused, open: r.sockets.size, upstream: `${r.upstream.kind}://${r.upstream.host}:${r.upstream.port}` };
}

export async function stop(id: string) {
  const r = relays.get(id);
  if (!r) return;
  relays.delete(id);
  for (const s of r.sockets) s.destroy();
  await new Promise<void>((resolve) => r.server.close(() => resolve()));
}
