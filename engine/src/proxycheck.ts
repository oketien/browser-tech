/**
 * Proxy checks (55): alive or not, exit IP, where it is, how slow, and what
 * kind of address (residential, mobile, datacenter). Every request goes
 * through the proxy being checked, so this machine's own address is not
 * shown to the lookup services.
 */
import * as http from "node:http";
import * as https from "node:https";
import type * as net from "node:net";
import * as tls from "node:tls";
import * as geo from "camoucore/geolocation.js";
import { RpcError } from "./errors.js";
import { connect, type Upstream } from "./relay.js";
import { hopOf, isTunnel, withHop } from "./tunnels.js";

const TIMEOUT_MS = 15_000;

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
    checkedAt: new Date().toISOString(),
  };
}

export async function check(p: { proxy?: unknown; lookup?: unknown }): Promise<CheckResult> {
  const hop = hopOf(p.proxy);
  if (!hop) throw new RpcError("the proxy is not valid", "bad_request");
  if (isTunnel(hop)) {
    try {
      return await withHop(hop, (u) => check({ proxy: u, lookup: p.lookup }));
    } catch (e) {
      return { ...blank(), error: e instanceof Error ? e.message : String(e) };
    }
  }
  const u = hop;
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
    return result;
  }
  // Where it exits: ip-api (through the proxy) knows the ISP and the kind of address.
  if (p.lookup !== false) {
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
  return result;
}
