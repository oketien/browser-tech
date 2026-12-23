// The app for the proxy tests: harness.mjs's App, but patient with the
// engine's first answer. On a loaded machine the engine (Node.js reading
// thousands of module files) can take more than the 30 s the app gives its
// first call; App.open() then fails although the engine is ready a little
// later. Here the first call is retried for up to 3 minutes.

import fs from "node:fs";
import path from "node:path";
import { App, waitUntil } from "./harness.mjs";

export class PatientApp extends App {
  async open() {
    try {
      await super.open();
    } catch (e) {
      if (!this.session || !/engine\.info|did not answer|engine/i.test(e.message)) throw e;
      await waitUntil(
        async () => {
          this.engineInfo = await this.engine("engine.info");
          return true;
        },
        "the engine to answer",
        180_000,
        3000,
      );
    }
  }
}

export async function startPatientApp(opts) {
  // The proxy check's UDP test asks a STUN server through each proxy: a local
  // address nothing answers on, unless the test brings its own, keeps it off
  // the internet (the public default would also be looked up in DNS here).
  const app = new PatientApp({ ...opts, settings: { proxyCheckStun: "127.0.0.1:9", ...opts.settings } });
  try {
    await app.init();
  } catch (e) {
    const logs = app.logs();
    await app.stop().catch(() => {});
    throw new Error(`starting the app: ${e.message}\n${logs}`);
  }
  return app;
}

/** The app log lines since `mark` (a length from logLength()). */
export function appLog(app) {
  try {
    const dir = path.join(app.data, "logs");
    const newest = fs
      .readdirSync(dir)
      .map((f) => path.join(dir, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    return newest ? fs.readFileSync(newest, "utf8") : "";
  } catch {
    return "";
  }
}

/** A profile's history (opened, rotated, launch_failed...). */
export function history(app, id, limit = 50) {
  return app.invoke("profiles_history", { id, limit });
}

/** Seconds since `t0`, for messages. */
export const secs = (t0) => ((Date.now() - t0) / 1000).toFixed(1);

/**
 * Puts the GeoIP database (item 17, needed by 63) into the app's data. The
 * first time it is downloaded by the app itself (geoip.update, ~55 MB); a copy
 * is kept in PROXY_GEOIP_CACHE (default <workRoot>/proxy-geoip-cache) so the
 * next sandboxes start with it. Returns geoip.status.
 */
export async function installGeoip(app) {
  const { workRoot } = await import("./harness.mjs");
  const dest = path.join(app.data, "cache", "engine", "camoucore", "geoip");
  const cache = process.env.PROXY_GEOIP_CACHE ?? path.join(workRoot, "proxy-geoip-cache");
  const status = () => app.engine("geoip.status");
  const s0 = await status();
  if (s0.installed) return s0;
  const cached = path.join(cache, "mmdb", path.basename(s0.path));
  if (fs.existsSync(cached)) {
    fs.mkdirSync(path.join(dest, "mmdb"), { recursive: true });
    fs.copyFileSync(cached, s0.path);
    for (const f of ["config.yml"]) if (fs.existsSync(path.join(cache, f))) fs.copyFileSync(path.join(cache, f), path.join(dest, f));
  } else {
    await app.engine("geoip.update", { force: true });
    fs.mkdirSync(path.join(cache, "mmdb"), { recursive: true });
    // Copied under a temporary name and renamed: tests running at once never read half a file.
    const tmp = `${cached}.${process.pid}.tmp`;
    fs.copyFileSync(s0.path, tmp);
    fs.renameSync(tmp, cached);
    for (const f of ["config.yml"]) if (fs.existsSync(path.join(dest, f))) fs.copyFileSync(path.join(dest, f), path.join(cache, f));
  }
  return status();
}

/* ------------------------------------------------------------ what a browser process talks to */

const hexAddr = (h) => {
  const [ip, port] = h.split(":");
  if (ip.length === 8) return { host: [3, 2, 1, 0].map((i) => parseInt(ip.slice(i * 2, i * 2 + 2), 16)).join("."), port: parseInt(port, 16) };
  // IPv6, four little-endian words
  const words = [];
  for (let w = 0; w < 4; w++) {
    const g = ip.slice(w * 8, w * 8 + 8);
    const b = [3, 2, 1, 0].map((i) => g.slice(i * 2, i * 2 + 2)).join("");
    words.push(b.slice(0, 4), b.slice(4, 8));
  }
  let host = words.map((x) => x.replace(/^0+(?=.)/, "")).join(":").toLowerCase();
  if (host.startsWith("0:0:0:0:0:ffff:")) {
    const v4 = words.slice(6).join("");
    host = [0, 2, 4, 6].map((i) => parseInt(v4.slice(i, i + 2), 16)).join(".");
  }
  return { host, port: parseInt(port, 16) };
};
const TCP_STATE = { "01": "ESTABLISHED", "02": "SYN_SENT", "06": "TIME_WAIT", "08": "CLOSE_WAIT", "0A": "LISTEN" };

/** Sockets in /proc/net/{tcp,tcp6,udp,udp6}: [{proto, local, remote, state, inode}]. */
export function procSockets() {
  const out = [];
  for (const proto of ["tcp", "tcp6", "udp", "udp6"]) {
    let text = "";
    try {
      text = fs.readFileSync(`/proc/net/${proto}`, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10) continue;
      out.push({ proto: proto.replace("6", ""), local: hexAddr(f[1]), remote: hexAddr(f[2]), state: TCP_STATE[f[3]] ?? f[3], inode: f[9] });
    }
  }
  return out;
}

/** Processes whose command line names `needle` (a profile id): [{pid, cmd}]. */
export function processesWith(needle) {
  const out = [];
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
      if (cmd.includes(needle)) out.push({ pid: Number(pid), cmd });
    } catch {
      /* gone */
    }
  }
  return out;
}

/** The sockets the browser of profile `id` holds (every process of it). */
export function browserSockets(id) {
  const procs = processesWith(id).filter((p) => !/camou-manager|node /.test(p.cmd));
  const inodes = new Set();
  for (const { pid } of procs) {
    let fds = [];
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (m) inodes.add(m[1]);
      } catch {
        /* closed */
      }
    }
  }
  return { pids: procs.map((p) => p.pid), sockets: procSockets().filter((s) => inodes.has(s.inode)) };
}

/** Who listens on TCP `port`: [{host}] (IPv4 and IPv6). */
export function listenersOn(port) {
  return procSockets().filter((s) => s.proto === "tcp" && s.state === "LISTEN" && s.local.port === port).map((s) => s.local.host);
}

/** The local relay a running profile's browser is connected to (the port of its open proxy connections). */
export function relayPortsOf(id) {
  const { sockets } = browserSockets(id);
  return [...new Set(sockets.filter((s) => s.proto === "tcp" && s.state === "ESTABLISHED" && s.remote.host === "127.0.0.1").map((s) => s.remote.port))];
}

/** Runs a profile action (traffic, rotate, openUrl...) on a running profile. */
export function control(app, id, action, params = {}) {
  return app.invoke("profile_control", { id, action, params });
}

/** Polls `fn` until it gives a value (not null/undefined/false) and returns it. */
export async function pollFor(fn, what, timeoutMs = 30_000, everyMs = 250) {
  let value = null;
  await waitUntil(async () => {
    value = await fn();
    return value !== null && value !== undefined && value !== false;
  }, what, timeoutMs, everyMs);
  return value;
}
