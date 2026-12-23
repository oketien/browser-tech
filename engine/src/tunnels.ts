/**
 * One tunnel process per profile (or per check): Xray-core for share links
 * and WireGuard, wireproxy-awg for AmneziaWG. Each listens for SOCKS5 on
 * 127.0.0.1 with a random login, and that becomes the profile's upstream.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { TMP_DIR } from "./config.js";
import { RpcError } from "./errors.js";
import { parseLink, parseWireGuard, type TunnelKind, wireguardOutbound, wireproxyConfig } from "./links.js";
import { randomUUID } from "node:crypto";
import { type Upstream, upstreamOf } from "./relay.js";
import { log } from "./rpc.js";
import { ensure } from "./tools.js";

export interface TunnelSpec {
  kind: TunnelKind;
  config: string;
}

export interface Tunnel {
  upstream: Upstream;
  /** Whether the SOCKS5 port relays UDP (Xray does; wireproxy-awg does not). */
  udp: boolean;
  /** Why the last connection through the tunnel failed, as the tool said it (verbose tunnels only). */
  reason: () => string | null;
}

interface Running {
  proc: ChildProcess;
  dir: string;
}

const running = new Map<string, Running>();

export function specOf(v: unknown): TunnelSpec | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if ((o.kind === "xray" || o.kind === "wireguard" || o.kind === "amneziawg") && typeof o.config === "string" && o.config.trim()) {
    return { kind: o.kind, config: o.config };
  }
  return null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function waitListening(port: number, proc: ChildProcess, errors: () => string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  return new Promise((resolve, reject) => {
    let exited = false;
    proc.once("exit", (code) => {
      exited = true;
      reject(new RpcError(`the tunnel stopped (${code}): ${errors() || "no message"}`, "proxy"));
    });
    const tryOnce = () => {
      if (exited) return;
      const s = net.connect(port, "127.0.0.1");
      s.once("connect", () => {
        s.destroy();
        resolve();
      });
      s.once("error", () => {
        s.destroy();
        if (Date.now() > deadline) reject(new RpcError(`the tunnel did not start: ${errors() || "no answer"}`, "proxy"));
        else setTimeout(tryOnce, 150);
      });
    };
    tryOnce();
  });
}

/**
 * The cause at the end of Xray's chain ("failed to process outbound traffic >
 * proxy/hysteria: ... > tls: failed to verify certificate: ..."), which it
 * logs at info level only.
 */
export function failureOf(line: string): string | null {
  if (!/failed to process outbound traffic|failed to dial|failed to find an available destination/.test(line)) return null;
  const last = line.split(" > ").pop()?.trim() ?? "";
  return last.replace(/^[A-Z_]+ \(local\): /, "") || null;
}

/**
 * Builds the config, starts the process and waits for its SOCKS5 port.
 * `verbose` (a check) has Xray log each connection, so a failure can say why.
 */
export async function start(id: string, spec: TunnelSpec, opts: { verbose?: boolean } = {}): Promise<Tunnel> {
  stop(id);
  const port = await freePort();
  const username = "camou";
  const password = randomBytes(18).toString("base64url");
  // Secrets inside: a private folder, removed when the tunnel stops (and at engine start).
  const dir = fs.mkdtempSync(path.join(TMP_DIR, "tunnel-"));
  fs.chmodSync(dir, 0o700);
  let bin: string;
  let args: string[];
  let udp: boolean;
  // A config with AmneziaWG keys needs wireproxy-awg whatever it was saved as:
  // Xray would drop the keys and the server would never answer.
  const wg = spec.kind === "xray" ? null : parseWireGuard(spec.config);
  if (wg?.kind === "amneziawg") {
    const c = wg;
    bin = await ensure("wireproxy");
    const file = path.join(dir, "wireproxy.conf");
    fs.writeFileSync(file, wireproxyConfig(c, `127.0.0.1:${port}`, username, password), { mode: 0o600 });
    args = ["-s", "-c", file];
    udp = false;
  } else {
    const outbound = wg ? wireguardOutbound(wg) : parseLink(spec.config).outbound;
    bin = await ensure("xray");
    const config = {
      log: { loglevel: opts.verbose ? "info" : "warning" },
      inbounds: [
        {
          listen: "127.0.0.1",
          port,
          protocol: "socks",
          settings: { auth: "password", accounts: [{ user: username, pass: password }], udp: true, ip: "127.0.0.1" },
        },
      ],
      outbounds: [{ tag: "out", ...outbound }],
    };
    const file = path.join(dir, "xray.json");
    fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    args = ["run", "-c", file];
    udp = true;
  }
  let stderr = "";
  let reason: string | null = null;
  let partial = "";
  const proc = spawn(bin, args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const keep = (d: Buffer) => {
    const text = d.toString();
    stderr = (stderr + text).slice(-2000);
    if (!opts.verbose) return;
    // Whole lines only: a chunk may end inside one.
    const lines = (partial + text).split("\n");
    partial = lines.pop()?.slice(-4000) ?? "";
    for (const line of lines) reason = failureOf(line) ?? reason;
  };
  proc.stdout?.on("data", keep);
  proc.stderr?.on("data", keep);
  running.set(id, { proc, dir });
  proc.once("exit", (code) => {
    if (running.get(id)?.proc === proc) {
      running.delete(id);
      fs.rmSync(dir, { recursive: true, force: true });
      if (code !== null && code !== 0) log("warn", `tunnel for ${id.slice(0, 8)} stopped (${code}): ${stderr.trim().split("\n").pop() ?? ""}`);
    }
  });
  try {
    await waitListening(port, proc, () => stderr.trim().split("\n").slice(-3).join(" "));
  } catch (e) {
    stop(id);
    throw e;
  }
  return { upstream: { kind: "socks5", host: "127.0.0.1", port, username, password }, udp, reason: () => reason };
}

export function stop(id: string) {
  const r = running.get(id);
  if (!r) return;
  running.delete(id);
  r.proc.kill();
  fs.rmSync(r.dir, { recursive: true, force: true });
}

export function stopAll() {
  for (const id of [...running.keys()]) stop(id);
}

/** Config folders left by an engine that did not stop cleanly. */
export function cleanupStale() {
  for (const name of fs.readdirSync(TMP_DIR)) {
    if (name.startsWith("tunnel-")) fs.rmSync(path.join(TMP_DIR, name), { recursive: true, force: true });
  }
}

/** Xray carries UDP; wireproxy-awg, which runs AmneziaWG, does not. */
export function carriesUdp(spec: TunnelSpec): boolean {
  return spec.kind === "xray" || parseWireGuard(spec.config).kind !== "amneziawg";
}

/** A proxy or a tunnel spec, as the app sends it. */
export type Hop = Upstream | TunnelSpec;

export function hopOf(v: unknown): Hop | null {
  const spec = specOf(v);
  if (spec) return spec;
  const u = upstreamOf(v);
  return u && u.kind !== "direct" ? u : null;
}

export function isTunnel(h: Hop): h is TunnelSpec {
  return "config" in h;
}

/** Runs `fn` with the hop as a plain upstream; a tunnel (a verbose one) lives just that long. */
export async function withHop<T>(h: Hop, fn: (u: Upstream, t: Tunnel | null) => Promise<T>): Promise<T> {
  if (!isTunnel(h)) return fn(h, null);
  const id = `check-${randomUUID()}`;
  try {
    const t = await start(id, h, { verbose: true });
    return await fn(t.upstream, t);
  } finally {
    stop(id);
  }
}

process.on("exit", stopAll);
