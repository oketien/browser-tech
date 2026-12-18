/**
 * Share links (vmess://, vless://, trojan://, ss://) and WireGuard or
 * AmneziaWG configs, read into what Xray-core and wireproxy-awg run. Field
 * names follow Xray's documented config (xtls.github.io/config).
 */
import { RpcError } from "./errors.js";

export type TunnelKind = "xray" | "wireguard" | "amneziawg";

export interface LinkInfo {
  protocol: "vmess" | "vless" | "trojan" | "shadowsocks";
  name: string;
  host: string;
  port: number;
  outbound: Record<string, unknown>;
}

function bad(msg: string): never {
  throw new RpcError(msg, "bad_request");
}

function b64(s: string): string {
  const t = s.trim().replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(t + "=".repeat((4 - (t.length % 4)) % 4), "base64").toString("utf8");
}

function portOf(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) bad("the link has no valid port");
  return n;
}

function list(v: string | null | undefined): string[] | undefined {
  const l = (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return l.length ? l : undefined;
}

/** Xray streamSettings from the usual link parameters. */
function stream(q: (k: string) => string | null, fallbackHost: string): Record<string, unknown> {
  const network = (q("type") || q("net") || "tcp").toLowerCase();
  const security = (q("security") || "none").toLowerCase();
  const host = q("host") || undefined;
  const path = q("path") || undefined;
  const s: Record<string, unknown> = { network: network === "http" ? "xhttp" : network, security };
  const sni = q("sni") || q("peer") || host || fallbackHost;
  const fp = q("fp") || undefined;
  if (security === "tls") {
    // Xray 26 removed allowInsecure: a link's pinned hash (pcs) or name to verify
    // (vcn) replaces it, and without them the certificate is verified as usual.
    s.tlsSettings = {
      serverName: sni,
      fingerprint: fp,
      alpn: list(q("alpn")),
      pinnedPeerCertSha256: q("pcs") || undefined,
      verifyPeerCertByName: q("vcn") || undefined,
    };
  } else if (security === "reality") {
    const pbk = q("pbk");
    if (!pbk) bad("a REALITY link needs its public key (pbk)");
    s.realitySettings = { serverName: sni, fingerprint: fp || "chrome", publicKey: pbk, shortId: q("sid") || "", spiderX: q("spx") || undefined };
  } else if (security !== "none" && security !== "") {
    bad(`unsupported security ${security}`);
  }
  switch (s.network) {
    case "tcp":
    case "raw":
      if ((q("headerType") || "").toLowerCase() === "http") {
        s.tcpSettings = { header: { type: "http", request: { path: [path || "/"], headers: host ? { Host: list(host) } : undefined } } };
      }
      break;
    case "ws":
      s.wsSettings = { path: path || "/", host };
      break;
    case "grpc":
      s.grpcSettings = { serviceName: q("serviceName") || path || "", multiMode: q("mode") === "multi" || undefined };
      break;
    case "httpupgrade":
      s.httpupgradeSettings = { path: path || "/", host };
      break;
    case "xhttp":
    case "splithttp":
      s.network = "xhttp";
      s.xhttpSettings = { path: path || "/", host, mode: q("mode") || undefined };
      break;
    case "kcp":
    case "mkcp":
      s.network = "kcp";
      s.kcpSettings = { header: { type: q("headerType") || "none" }, seed: q("seed") || undefined };
      break;
    default:
      bad(`unsupported transport ${network}`);
  }
  return s;
}

export function parseLink(raw: string): LinkInfo {
  const link = raw.trim();
  const scheme = /^([a-z0-9]+):\/\//i.exec(link)?.[1]?.toLowerCase();
  if (scheme === "vmess") {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(b64(link.slice(8).split("#")[0]));
    } catch {
      bad("the vmess:// link is not readable");
    }
    const host = String(j.add ?? "").trim();
    if (!host) bad("the vmess:// link has no server");
    const port = portOf(j.port);
    // The vmess JSON names: net is the transport, type its header, tls the security.
    const names: Record<string, string> = { type: "net", security: "tls", headerType: "type", serviceName: "path" };
    const q = (k: string) => {
      const v = j[names[k] ?? k];
      return v === undefined || v === null || v === "" ? null : String(v);
    };
    if (Number(j.aid ?? 0) > 0) bad("VMess with alterId above 0 is no longer supported by Xray");
    return {
      protocol: "vmess",
      name: String(j.ps ?? ""),
      host,
      port,
      outbound: {
        protocol: "vmess",
        settings: { vnext: [{ address: host, port, users: [{ id: String(j.id ?? ""), security: String(j.scy || "auto") }] }] },
        streamSettings: stream(q, host),
      },
    };
  }
  if (scheme === "vless" || scheme === "trojan") {
    let u: URL;
    try {
      u = new URL(link);
    } catch {
      bad(`the ${scheme}:// link is not readable`);
    }
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (!host) bad(`the ${scheme}:// link has no server`);
    const port = portOf(u.port || 443);
    const secret = decodeURIComponent(u.username);
    if (!secret) bad(`the ${scheme}:// link has no ${scheme === "vless" ? "id" : "password"}`);
    const q = (k: string) => u.searchParams.get(k);
    const name = decodeURIComponent(u.hash.slice(1));
    if (scheme === "vless") {
      if ((q("encryption") || "none") !== "none") bad("VLESS encryption other than none is not supported");
      return {
        protocol: "vless",
        name,
        host,
        port,
        outbound: {
          protocol: "vless",
          settings: { vnext: [{ address: host, port, users: [{ id: secret, encryption: "none", flow: q("flow") || undefined }] }] },
          streamSettings: stream(q, host),
        },
      };
    }
    // Trojan is TLS unless the link says otherwise.
    const tq = (k: string) => (k === "security" ? q(k) || "tls" : q(k));
    return {
      protocol: "trojan",
      name,
      host,
      port,
      outbound: { protocol: "trojan", settings: { servers: [{ address: host, port, password: secret }] }, streamSettings: stream(tq, host) },
    };
  }
  if (scheme === "ss") {
    const body = link.slice(5);
    const [main, frag = ""] = body.split("#");
    const name = decodeURIComponent(frag);
    let method: string;
    let password: string;
    let host: string;
    let port: number;
    const at = main.lastIndexOf("@");
    if (at > 0) {
      // SIP002: userinfo is base64(method:password), or percent-encoded for 2022 ciphers.
      const user = decodeURIComponent(main.slice(0, at));
      const info = user.includes(":") ? user : b64(user);
      const i = info.indexOf(":");
      method = info.slice(0, i);
      password = info.slice(i + 1);
      const u = new URL(`ss://x@${main.slice(at + 1).split(/[/?]/)[0]}`);
      host = u.hostname.replace(/^\[|\]$/g, "");
      port = portOf(u.port);
      if (/[?&]plugin=/.test(main)) bad("Shadowsocks plugins are not supported");
    } else {
      // Legacy: base64(method:password@host:port).
      const dec = b64(main.split(/[/?]/)[0]);
      const m = /^([^:]+):(.*)@([^@]+):(\d+)$/.exec(dec);
      if (!m) bad("the ss:// link is not readable");
      [, method, password, host] = m;
      port = portOf(m[4]);
    }
    if (!method || !host) bad("the ss:// link is not readable");
    return {
      protocol: "shadowsocks",
      name,
      host,
      port,
      outbound: { protocol: "shadowsocks", settings: { servers: [{ address: host, port, method: method.toLowerCase(), password }] } },
    };
  }
  bad("not a vmess://, vless://, trojan:// or ss:// link");
}

/* ------------------------------------------------------------ WireGuard */

export interface WgConfig {
  kind: "wireguard" | "amneziawg";
  iface: [string, string][];
  peers: [string, string][][];
  host: string;
  port: number;
}

const IFACE_KEYS = ["PrivateKey", "Address", "DNS", "MTU"];
const AWG_KEYS = ["Jc", "Jmin", "Jmax", "S1", "S2", "S3", "S4", "H1", "H2", "H3", "H4", "I1", "I2", "I3", "I4", "I5"];
const PEER_KEYS = ["PublicKey", "PresharedKey", "Endpoint", "AllowedIPs", "PersistentKeepalive"];

/** A wg-quick or awg-quick config; any AmneziaWG key makes it AmneziaWG. */
export function parseWireGuard(text: string): WgConfig {
  const iface: [string, string][] = [];
  const peers: [string, string][][] = [];
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[#;].*$/, "").trim();
    if (!line) continue;
    const sec = /^\[(\w+)\]$/.exec(line);
    if (sec) {
      section = sec[1].toLowerCase();
      if (section === "peer") peers.push([]);
      continue;
    }
    const i = line.indexOf("=");
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    if (!value || /[\r\n]/.test(value)) continue;
    const canon = (keys: string[]) => keys.find((k) => k.toLowerCase() === key.toLowerCase());
    if (section === "interface") {
      const k = canon([...IFACE_KEYS, ...AWG_KEYS]);
      if (k) iface.push([k, value]);
    } else if (section === "peer" && peers.length) {
      const k = canon(PEER_KEYS);
      if (k) peers[peers.length - 1].push([k, value]);
    }
  }
  const get = (pairs: [string, string][], k: string) => pairs.find(([x]) => x === k)?.[1];
  if (!get(iface, "PrivateKey")) bad("the WireGuard config has no PrivateKey");
  if (!get(iface, "Address")) bad("the WireGuard config has no Address");
  if (!peers.length || !get(peers[0], "PublicKey") || !get(peers[0], "Endpoint")) bad("the WireGuard config needs a [Peer] with PublicKey and Endpoint");
  const ep = get(peers[0], "Endpoint") as string;
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(ep);
  if (!m) bad("the peer's Endpoint must be host:port");
  const awg = iface.some(([k, v]) => AWG_KEYS.includes(k) && v !== "0");
  return { kind: awg ? "amneziawg" : "wireguard", iface, peers, host: m[1], port: portOf(m[2]) };
}

/** Xray's wireguard outbound: userspace (no root, every OS), and it carries UDP. */
export function wireguardOutbound(c: WgConfig): Record<string, unknown> {
  const get = (pairs: [string, string][], k: string) => pairs.find(([x]) => x === k)?.[1];
  return {
    protocol: "wireguard",
    settings: {
      secretKey: get(c.iface, "PrivateKey"),
      address: list(get(c.iface, "Address")),
      mtu: Number(get(c.iface, "MTU")) || undefined,
      noKernelTun: true,
      // Names are resolved by these servers, asked through the tunnel.
      remoteDNS: dnsOf(c),
      peers: c.peers.map((p) => ({
        publicKey: get(p, "PublicKey"),
        preSharedKey: get(p, "PresharedKey"),
        endpoint: get(p, "Endpoint"),
        keepAlive: Number(get(p, "PersistentKeepalive")) || undefined,
        allowedIPs: list(get(p, "AllowedIPs")) ?? ["0.0.0.0/0", "::/0"],
      })),
    },
  };
}

/** The tunnel's own DNS servers (the config's, else a public resolver), asked through the tunnel. */
export function dnsOf(c: WgConfig): string[] {
  const d = list(c.iface.find(([k]) => k === "DNS")?.[1])?.filter((x) => /^[0-9a-f.:]+$/i.test(x));
  return d?.length ? d : ["1.1.1.1"];
}

/** wireproxy-awg's config: the tunnel and a SOCKS5 listener with a login. */
export function wireproxyConfig(c: WgConfig, listen: string, user: string, pass: string): string {
  const lines = ["[Interface]", ...c.iface.map(([k, v]) => `${k} = ${v}`)];
  if (!c.iface.some(([k]) => k === "DNS")) lines.push("DNS = 1.1.1.1");
  for (const p of c.peers) lines.push("", "[Peer]", ...p.map(([k, v]) => `${k} = ${v}`));
  lines.push("", "[Socks5]", `BindAddress = ${listen}`, `Username = ${user}`, `Password = ${pass}`, "");
  return lines.join("\n");
}

/** What the app shows and stores for a link or a WireGuard config, checked the way the tunnel reads it. */
export function describe(p: { text?: unknown }) {
  const text = typeof p.text === "string" ? p.text.trim() : "";
  if (!text) bad("nothing to read");
  if (/^[a-z0-9]+:\/\//i.test(text)) {
    const l = parseLink(text);
    return { kind: "xray" as TunnelKind, protocol: l.protocol, name: l.name, host: l.host, port: l.port };
  }
  const c = parseWireGuard(text);
  return { kind: c.kind as TunnelKind, protocol: c.kind, name: "", host: c.host, port: c.port };
}
