/**
 * Proxy checks (55): alive or not, exit IP, where it is, how slow, what kind
 * of address (residential, mobile, datacenter), and whether it carries UDP
 * and from which address that leaves (a STUN request through it). Every
 * request goes through the proxy being checked, so this machine's own
 * address is not shown to the lookup services.
 */
import { randomBytes } from "node:crypto";
import * as dgram from "node:dgram";
import { lookup as dnsLookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import * as geo from "camoucore/geolocation.js";
import { RpcError } from "./errors.js";
import { connect, udpAssociation, udpHeader, udpUnwrap, type Upstream } from "./relay.js";
import { hopOf, isTunnel, type Tunnel, withHop } from "./tunnels.js";

const TIMEOUT_MS = 15_000;
/** The STUN server the UDP check asks when the app names none (Settings, Proxy check STUN server). */
export const DEFAULT_STUN = "stun.l.google.com:19302";
/** How long the UDP check waits for the STUN answer through the proxy. */
const UDP_TIMEOUT_MS = 6_000;

/** GET a URL through the upstream (absolute form to an HTTP proxy for http://, a tunnel otherwise). */
export async function fetchVia(u: Upstream, url: string, timeoutMs = TIMEOUT_MS): Promise<{ status: number; body: string }> {
  const target = new URL(url);
  const secure = target.protocol === "https:";
  const port = Number(target.port || (secure ? 443 : 80));
  let socket: net.Socket | tls.TLSSocket | null = null;
  const opts: http.RequestOptions = { method: "GET", headers: { Connection: "close", "User-Agent": "Mozilla/5.0", Accept: "*/*" } };
  if (!secure && (u.kind === "http" || u.kind === "https")) {
    // Plain http through an HTTP proxy: ask the proxy for the absolute URL.
    const raw = await connect({ kind: "direct", host: "", port: 0 }, u.host, u.port, timeoutMs);
    socket = u.kind === "https" ? tls.connect({ socket: raw, servername: u.host }) : raw;
    Object.assign(opts, { path: url, createConnection: () => socket, headers: { ...opts.headers, Host: target.host } });
    if (u.username) {
      (opts.headers as Record<string, string>)["Proxy-Authorization"] = `Basic ${Buffer.from(`${u.username}:${u.password ?? ""}`).toString("base64")}`;
    }
  } else {
    const raw = await connect(u, target.hostname, port, timeoutMs);
    socket = secure ? tls.connect({ socket: raw, servername: target.hostname }) : raw;
    Object.assign(opts, { path: target.pathname + target.search, createConnection: () => socket, headers: { ...opts.headers, Host: target.host } });
  }
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer from ${target.host}`)), timeoutMs);
      const req = (secure ? https : http).request({ ...opts, agent: undefined }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      });
      req.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.end();
    });
  } finally {
    socket?.destroy();
  }
}

export interface CheckResult {
  ok: boolean;
  ip: string | null;
  /** Time to open a tunnel to a well-known host, in ms. */
  latencyMs: number | null;
  countryCode: string | null;
  country: string | null;
  city: string | null;
  timezone: string | null;
  isp: string | null;
  asn: string | null;
  type: "residential" | "mobile" | "datacenter" | "unknown";
  error: string | null;
  /** Carries UDP (WebRTC, HTTP/3): true, false, or null when not checked (a dead proxy, or the check skipped it). */
  udp: boolean | null;
  /** The address UDP leaves from, as the STUN server saw it (may differ from `ip`). */
  udpIp: string | null;
  /** Why there is no UDP, or why it could not be told. */
  udpError: string | null;
  checkedAt: string;
}

const HOSTING = /(amazon|aws|google cloud|googleusercontent|microsoft|azure|digitalocean|linode|akamai|ovh|hetzner|vultr|contabo|leaseweb|choopa|oracle|alibaba|tencent|scaleway|m247|datacamp|cdn77|hosting|server|data ?center|cloud)/i;

function blank(): CheckResult {
  return {
    ok: false,
    ip: null,
    latencyMs: null,
    countryCode: null,
    country: null,
    city: null,
    timezone: null,
    isp: null,
    asn: null,
    type: "unknown",
    error: null,
    udp: null,
    udpIp: null,
    udpError: null,
    checkedAt: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------ STUN */

const MAGIC = 0x2112a442;

/** host:port of a STUN server ("stun:" prefix and a missing port allowed: 3478). */
export function stunServerOf(v: unknown): { host: string; port: number } {
  const text = (typeof v === "string" && v.trim() ? v.trim() : DEFAULT_STUN).replace(/^stuns?:(\/\/)?/i, "");
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(text) ?? /^([^:/\s]+)(?::(\d+))?$/.exec(text);
  const port = Number(m?.[2] ?? 3478);
  if (!m || !Number.isInteger(port) || port < 1 || port > 65535) throw new RpcError(`the STUN server "${text}" is not host:port`, "bad_request");
  return { host: m[1], port };
}

/** A Binding request (RFC 5389) with a random transaction id. */
export function stunRequest(): { packet: Buffer; id: Buffer } {
  const id = randomBytes(12);
  const packet = Buffer.alloc(20);
  packet.writeUInt16BE(0x0001, 0);
  packet.writeUInt32BE(MAGIC, 4);
  id.copy(packet, 8);
  return { packet, id };
}

/** The mapped address in a Binding success answer to `id`; null for anything else. */
export function stunMapped(msg: Buffer, id: Buffer): { address: string; port: number } | null {
  if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0101 || msg.readUInt32BE(4) !== MAGIC || !msg.subarray(8, 20).equals(id)) return null;
  const end = Math.min(msg.length, 20 + msg.readUInt16BE(2));
  let plain: { address: string; port: number } | null = null;
  for (let at = 20; at + 4 <= end; ) {
    const type = msg.readUInt16BE(at);
    const len = msg.readUInt16BE(at + 2);
    const v = msg.subarray(at + 4, at + 4 + len);
    at += 4 + len + ((4 - (len % 4)) % 4);
    if (v.length < 8 || (v[1] !== 1 && v[1] !== 2)) continue;
    const v6 = v[1] === 2;
    if (v6 && v.length < 20) continue;
    // XOR-MAPPED-ADDRESS (and its pre-RFC number), else MAPPED-ADDRESS.
    if (type === 0x0020 || type === 0x8020) {
      const port = v.readUInt16BE(2) ^ (MAGIC >>> 16);
      const key = Buffer.concat([Buffer.alloc(4), id]);
      key.writeUInt32BE(MAGIC, 0);
      const raw = Buffer.from(v.subarray(4, v6 ? 20 : 8).map((b, i) => b ^ key[i]));
      return { address: ipText(raw), port };
    }
    if (type === 0x0001) plain = { address: ipText(v.subarray(4, v6 ? 20 : 8)), port: v.readUInt16BE(2) };
  }
  return plain;
}

function ipText(b: Buffer): string {
  if (b.length === 4) return [...b].join(".");
  const parts: string[] = [];
  for (let i = 0; i < 16; i += 2) parts.push(b.readUInt16BE(i).toString(16));
  // The short form, as net and the browsers print it.
  return new URL(`http://[${parts.join(":")}]`).hostname.replace(/^\[|\]$/g, "");
}

/**
 * Whether the upstream carries UDP: a STUN Binding request through its UDP
 * relay (SOCKS5 UDP ASSOCIATE; a tunnel's local SOCKS5 port relays into the
 * tunnel), and the address the STUN server saw it come from. The server is
 * asked by name, so the proxy resolves it; a proxy that does not take names
 * in datagrams gets the address after half the wait.
 */
export async function udpCheck(u: Upstream, stun: { host: string; port: number }, timeoutMs = UDP_TIMEOUT_MS): Promise<Pick<CheckResult, "udp" | "udpIp" | "udpError">> {
  if (u.kind !== "socks5") {
    return { udp: false, udpIp: null, udpError: `${u.kind.toUpperCase()} proxies carry TCP only` };
  }
  let a: Awaited<ReturnType<typeof udpAssociation>>;
  try {
    a = await udpAssociation(u, timeoutMs);
  } catch (e) {
    return { udp: false, udpIp: null, udpError: e instanceof Error ? e.message : String(e) };
  }
  const sock = dgram.createSocket(a.family === 6 ? "udp6" : "udp4");
  const timers: NodeJS.Timeout[] = [];
  try {
    const { packet, id } = stunRequest();
    const byName = udpHeader(stun.host, stun.port);
    return await new Promise((resolve) => {
      const done = (r: Pick<CheckResult, "udp" | "udpIp" | "udpError">) => {
        for (const t of timers) clearTimeout(t);
        resolve(r);
      };
      sock.on("message", (msg, from) => {
        if (from.port !== a.port) return;
        const d = udpUnwrap(msg);
        const mapped = d && stunMapped(d.data, id);
        if (mapped) done({ udp: true, udpIp: mapped.address, udpError: null });
      });
      sock.on("error", (e) => done({ udp: false, udpIp: null, udpError: e.message }));
      a.ctl.once("close", () => done({ udp: false, udpIp: null, udpError: "the proxy closed the UDP association" }));
      const send = (head: Buffer) => sock.send(Buffer.concat([head, packet]), a.port, a.address, () => undefined);
      // Datagrams get lost: the request goes again, as STUN clients do.
      for (const at of [0, 400, 1200]) timers.push(setTimeout(() => send(byName), at));
      if (!net.isIP(stun.host)) {
        timers.push(
          setTimeout(() => {
            void dnsLookup(stun.host).then(
              (ip) => {
                const head = udpHeader(ip.address, stun.port);
                send(head);
                timers.push(setTimeout(() => send(head), 800));
              },
              () => undefined,
            );
          }, timeoutMs / 2),
        );
      }
      timers.push(
        setTimeout(
          () => done({ udp: false, udpIp: null, udpError: `no answer from the STUN server ${stun.host}:${stun.port} through the proxy: it takes UDP but nothing comes back` }),
          timeoutMs,
        ),
      );
    });
  } finally {
    for (const t of timers) clearTimeout(t);
    sock.close();
    a.ctl.destroy();
  }
}

/* ------------------------------------------------------------ the check */

export async function check(p: { proxy?: unknown; lookup?: unknown; udp?: unknown; stun?: unknown }): Promise<CheckResult> {
  const hop = hopOf(p.proxy);
  if (!hop) throw new RpcError("the proxy is not valid", "bad_request");
  // A STUN setting that cannot be read leaves UDP unknown, never the proxy dead.
  let stun: { host: string; port: number } | null = null;
  let stunError: string | null = null;
  if (p.udp !== false) {
    try {
      stun = stunServerOf(p.stun);
    } catch (e) {
      stunError = e instanceof Error ? e.message : String(e);
    }
  }
  let result: CheckResult;
  if (isTunnel(hop)) {
    try {
      result = await withHop(hop, (u, t) => checkUpstream(u, p.lookup !== false, stun, t));
    } catch (e) {
      result = { ...blank(), error: e instanceof Error ? e.message : String(e) };
    }
  } else {
    result = await checkUpstream(hop, p.lookup !== false, stun, null);
  }
  if (result.ok && stunError) result.udpError = stunError;
  return result;
}

/** The checks on a plain upstream; `tunnel` when it is a tunnel's local port. */
async function checkUpstream(u: Upstream, lookup: boolean, stun: { host: string; port: number } | null, tunnel: Tunnel | null): Promise<CheckResult> {
  const result = blank();
  try {
    // A TLS handshake through the proxy: a tunnel answers the CONNECT before it
    // reaches anything, so only a reply from the far side measures the path.
    const t0 = performance.now();
    const raw = await connect(u, "www.google.com", 443, TIMEOUT_MS);
    const s = tls.connect({ socket: raw, servername: "www.google.com" });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no TLS answer through the proxy")), TIMEOUT_MS);
      s.once("secureConnect", () => (clearTimeout(timer), resolve()));
      s.once("error", (e) => (clearTimeout(timer), reject(e)));
    }).finally(() => s.destroy());
    result.latencyMs = Math.round(performance.now() - t0);
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
    // The tunnel's own words are the reason (a refused certificate, a wrong password...);
    // its log line may come a moment after the connection closed.
    if (tunnel && !tunnel.reason()) await new Promise((r) => setTimeout(r, 400));
    const why = tunnel?.reason();
    if (why) result.error = `${result.error}: ${why}`;
    return result;
  }
  // Where it exits: ip-api (through the proxy) knows the ISP and the kind of address.
  if (lookup) {
    try {
      const r = await fetchVia(u, "http://ip-api.com/json/?fields=status,message,query,country,countryCode,city,timezone,isp,org,as,mobile,proxy,hosting");
      const d = JSON.parse(r.body) as Record<string, unknown>;
      if (d.status === "success") {
        result.ip = String(d.query);
        result.country = (d.country as string) ?? null;
        result.countryCode = (d.countryCode as string) ?? null;
        result.city = (d.city as string) ?? null;
        result.timezone = (d.timezone as string) ?? null;
        result.isp = ((d.isp as string) || (d.org as string)) ?? null;
        result.asn = typeof d.as === "string" ? d.as.split(" ")[0] : null;
        result.type = d.mobile ? "mobile" : d.hosting ? "datacenter" : HOSTING.test(`${d.isp} ${d.org} ${d.as}`) ? "datacenter" : "residential";
      }
    } catch {
      /* fall back below */
    }
  }
  if (!result.ip) {
    for (const url of ["https://api.ipify.org", "https://checkip.amazonaws.com", "https://icanhazip.com"]) {
      try {
        const r = await fetchVia(u, url);
        const ip = r.body.trim();
        if (r.status === 200 && /^[0-9a-f:.]+$/i.test(ip)) {
          result.ip = ip;
          break;
        }
      } catch (e) {
        result.error = e instanceof Error ? e.message : String(e);
      }
    }
    if (result.ip) {
      try {
        const g = await geo.getGeolocation(result.ip);
        result.timezone = g.timezone ?? null;
        result.countryCode = g.locale.region ?? null;
      } catch {
        /* no GeoIP database: the IP alone */
      }
    }
  }
  result.ok = !!result.ip;
  if (result.ok) result.error = null;
  else result.error ??= "the proxy answered but no page could be reached through it";
  if (result.ok && stun) {
    // AmneziaWG's tool has no UDP relay at all: no need to ask it.
    Object.assign(result, tunnel && !tunnel.udp ? { udp: false, udpIp: null, udpError: "this tunnel (AmneziaWG) carries TCP only" } : await udpCheck(u, stun));
  }
  return result;
}
