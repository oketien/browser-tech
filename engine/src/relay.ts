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
  upstream: Upstream;
  up: number;
  down: number;
  failures: number;
  lastError: string | null;
  sockets: Set<net.Socket>;
}

const relays = new Map<string, Relay>();
const HEAD_LIMIT = 64 * 1024;
const CONNECT_TIMEOUT_MS = 20_000;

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

function tcp(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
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
    throw new Error(status?.[1] === "407" ? "the proxy refused the login (407)" : `the proxy refused the connection (${status?.[1] ?? "bad reply"})`);
  }
  return s;
}

async function viaSocks5(u: Upstream, host: string, port: number): Promise<net.Socket> {
  const s = await tcp(u.host, u.port);
  try {
    s.write(Buffer.from(u.username ? [5, 2, 0, 2] : [5, 1, 0]));
    const hello = await readReply(s, (b) => (b.length >= 2 ? 2 : null));
    if (hello[0] !== 5) throw new Error("not a SOCKS5 proxy");
    if (hello[1] === 2) {
      const user = Buffer.from(u.username ?? "");
      const pass = Buffer.from(u.password ?? "");
      s.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
      const r = await readReply(s, (b) => (b.length >= 2 ? 2 : null));
      if (r[1] !== 0) throw new Error("the proxy refused the login");
    } else if (hello[1] !== 0) {
      throw new Error(u.username ? "the proxy offers no login method this app speaks" : "the proxy wants a login");
    }
    let addr: Buffer;
    if (net.isIPv4(host)) addr = Buffer.from([1, ...host.split(".").map(Number)]);
    else if (net.isIPv6(host)) {
      const full = expandV6(host);
      addr = Buffer.concat([Buffer.from([4]), Buffer.from(full.split(":").flatMap((h) => [parseInt(h, 16) >> 8, parseInt(h, 16) & 255]))]);
    } else {
      const name = Buffer.from(host);
      addr = Buffer.concat([Buffer.from([3, name.length]), name]);
    }
    s.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, Buffer.from([port >> 8, port & 255])]));
    const reply = await readReply(s, (b) => {
      if (b.length < 5) return null;
      const n = b[3] === 1 ? 10 : b[3] === 4 ? 22 : b[3] === 3 ? 7 + b[4] : 10;
      return b.length >= n ? n : null;
    });
    if (reply[1] !== 0) throw new Error(`the proxy could not reach ${host}:${port} (SOCKS code ${reply[1]})`);
    return s;
  } catch (e) {
    s.destroy();
    throw e;
  }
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
  return withTimeout(timeoutMs, "connecting through the proxy", (ok, fail) => void run().then(ok, fail));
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

async function handle(r: Relay, client: net.Socket, head: Head, rest: Buffer) {
  if (header(head, "proxy-authorization") !== r.auth) {
    fail(client, "407 Proxy Authentication Required", 'Proxy-Authenticate: Basic realm="camou"\r\n');
    return;
  }
  const u = r.upstream;
  if (head.method === "CONNECT") {
    const hp = splitHostPort(head.target, 443);
    if (!hp) return fail(client, "400 Bad Request");
    let remote: net.Socket;
    try {
      remote = await connect(u, hp[0], hp[1]);
    } catch (e) {
      r.failures++;
      r.lastError = e instanceof Error ? e.message : String(e);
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
    r.failures++;
    r.lastError = e instanceof Error ? e.message : String(e);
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

/* ------------------------------------------------------------ API */

export interface RelayInfo {
  server: string;
  username: string;
  password: string;
}

/** Starts the profile's relay; the browser gets its address and login. */
export async function start(id: string, upstream: Upstream): Promise<RelayInfo> {
  await stop(id);
  const username = "camou";
  const password = randomBytes(18).toString("base64url");
  const server = net.createServer();
  const r: Relay = {
    id,
    server,
    port: 0,
    auth: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
    upstream,
    up: 0,
    down: 0,
    failures: 0,
    lastError: null,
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
  return { server: `http://127.0.0.1:${r.port}`, username, password };
}

/** New connections go through `upstream`; with `drop`, open ones are closed so the change applies now. */
export function setUpstream(id: string, upstream: Upstream, drop = false) {
  const r = relays.get(id);
  if (!r) return false;
  r.upstream = upstream;
  r.failures = 0;
  r.lastError = null;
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
  return { up: r.up, down: r.down, failures: r.failures, lastError: r.lastError, open: r.sockets.size, upstream: `${r.upstream.kind}://${r.upstream.host}:${r.upstream.port}` };
}

export async function stop(id: string) {
  const r = relays.get(id);
  if (!r) return;
  relays.delete(id);
  for (const s of r.sockets) s.destroy();
  await new Promise<void>((resolve) => r.server.close(() => resolve()));
}
