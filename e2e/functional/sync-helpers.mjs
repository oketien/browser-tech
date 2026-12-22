// Helpers for the sync area's functional tests (PLAN group J, items 47, 48):
// a real Camou Sync server (sync-server/), a TCP relay that can cut one app
// off the network, the app window's events, and reads of what the server
// keeps on disk.
//
// The server binary is not built here: build it once with
//   cd sync-server && CARGO_TARGET_DIR=$HOME/.cache/camou-sync-target cargo build
// (or point SYNC_BINARY at one). Its data goes under SYNC_DATA_ROOT (default
// a new folder in the system temp folder) and is removed afterwards unless
// KEEP_APP_DATA=1.

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { freePort, root, startApp, waitUntil } from "./harness.mjs";

export { waitUntil };

export const syncBinary =
  process.env.SYNC_BINARY ??
  [path.join(os.homedir(), ".cache", "camou-sync-target", "debug", "camou-sync"), path.join(root, "sync-server", "target", "debug", "camou-sync")].find((p) =>
    fs.existsSync(p),
  );

const servers = new Set();
process.once("exit", () => {
  for (const s of servers) s.kill();
});

/** Starts a Camou Sync server on 127.0.0.1 with its own data folder. */
export async function startSyncServer({ name = "sync", env = {} } = {}) {
  if (!syncBinary || !fs.existsSync(syncBinary)) {
    throw new Error("no camou-sync binary: build sync-server (CARGO_TARGET_DIR=$HOME/.cache/camou-sync-target cargo build) or set SYNC_BINARY");
  }
  const base = process.env.SYNC_DATA_ROOT ?? os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, `${name}-server-`));
  const dataDir = path.join(dir, "data");
  const port = await freePort();
  const logFile = path.join(dir, "server.log");
  const log = fs.openSync(logFile, "a");
  const child = spawn(syncBinary, ["serve"], {
    env: { ...process.env, CAMOU_SYNC_ADDR: `127.0.0.1:${port}`, CAMOU_SYNC_DATA: dataDir, RUST_LOG: "info", ...env },
    stdio: ["ignore", log, log],
  });
  const url = `http://127.0.0.1:${port}`;
  const server = {
    url,
    port,
    dir,
    dataDir,
    child,
    logs: (chars = 4000) => {
      try {
        return fs.readFileSync(logFile, "utf8").slice(-chars);
      } catch {
        return "";
      }
    },
    kill() {
      try {
        child.kill("SIGKILL");
      } catch {
        /* gone */
      }
    },
    async stop() {
      servers.delete(server);
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await waitUntil(() => child.exitCode !== null || child.signalCode !== null, "the sync server to stop", 10_000).catch(() => server.kill());
      }
      if (process.env.KEEP_APP_DATA !== "1") fs.rmSync(dir, { recursive: true, force: true });
    },
    /** Runs the server's admin command line on its data (invite, users, ...). */
    admin(...args) {
      return new Promise((resolve, reject) => {
        const p = spawn(syncBinary, args, { env: { ...process.env, CAMOU_SYNC_DATA: dataDir } });
        let out = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (out += d));
        p.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`camou-sync ${args.join(" ")}: ${code} ${out}`))));
      });
    },
    /** Every file the server keeps: the database (with its WAL) and the file chunks. */
    files() {
      const out = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else out.push(p);
        }
      };
      walk(dataDir);
      return out;
    },
    /** The server files whose raw bytes hold `needle` (UTF-8 and UTF-16LE, any case for ASCII). */
    filesContaining(needle) {
      const forms = [Buffer.from(needle, "utf8"), Buffer.from(needle, "utf16le")];
      return server.files().filter((f) => {
        const b = fs.readFileSync(f);
        return forms.some((n) => b.includes(n));
      });
    },
    /** A read-only SQLite handle on the server's database (close it after). */
    async db() {
      const { DatabaseSync } = await import("node:sqlite");
      return new DatabaseSync(path.join(dataDir, "camou-sync.db"), { readOnly: true });
    },
    /** A JSON call to the server's API (for checks the apps do not expose). */
    async api(method, route, body, token) {
      const res = await fetch(`${url}/api/v1${route}`, {
        method,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = text;
      }
      return { status: res.status, body: json };
    },
  };
  servers.add(server);
  try {
    await waitUntil(async () => (await fetch(`${url}/api/v1/info`)).ok, "the sync server to answer", 20_000);
  } catch (e) {
    server.kill();
    throw new Error(`${e.message}\n${server.logs()}`);
  }
  return server;
}

/**
 * A TCP relay to `port` on 127.0.0.1: an app given its address can be cut off
 * (every connection dropped, new ones closed at once) and let back on.
 */
export async function tcpRelay(port) {
  const open = new Set();
  let online = true;
  const srv = net.createServer((client) => {
    if (!online) {
      client.destroy();
      return;
    }
    const up = net.connect(port, "127.0.0.1");
    open.add(client);
    open.add(up);
    const done = () => {
      client.destroy();
      up.destroy();
      open.delete(client);
      open.delete(up);
    };
    client.on("error", done);
    up.on("error", done);
    client.on("close", done);
    up.on("close", done);
    client.pipe(up);
    up.pipe(client);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const relayPort = srv.address().port;
  return {
    port: relayPort,
    url: `http://127.0.0.1:${relayPort}`,
    get online() {
      return online;
    },
    setOnline(v) {
      online = v;
      if (!v) for (const s of open) s.destroy();
    },
    close: () =>
      new Promise((resolve) => {
        for (const s of open) s.destroy();
        srv.close(() => resolve());
      }),
  };
}

/**
 * Keeps the app window's `event` payloads (Tauri events, as the window gets
 * them) in window.__func[event]. Screen frames keep their size and the
 * colour of a few points of the picture instead of the picture.
 */
export async function captureEvents(app, event, keep = 300) {
  const r = await app.session.runAsync(
    `const done = arguments[arguments.length - 1];
     const name = arguments[0], keep = arguments[1];
     window.__func = window.__func || {};
     if (window.__func[name]) return done(true);
     const store = (window.__func[name] = []);
     const T = window.__TAURI_INTERNALS__;
     const push = (p) => { store.push({ at: Date.now(), payload: p }); if (store.length > keep) store.splice(0, store.length - keep); };
     T.invoke("plugin:event|listen", {
       event: name,
       target: { kind: "Any" },
       handler: T.transformCallback((e) => {
         const p = e.payload;
         if (p && p.type === "screen-frame" && typeof p.data === "string") {
           const bytes = Uint8Array.from(atob(p.data), (c) => c.charCodeAt(0));
           const entry = { type: p.type, view: p.view, meta: p.meta, size: bytes.length, jpeg: bytes[0] === 0xff && bytes[1] === 0xd8 };
           createImageBitmap(new Blob([bytes], { type: "image/jpeg" })).then((bmp) => {
             const c = document.createElement("canvas");
             c.width = bmp.width; c.height = bmp.height;
             const ctx = c.getContext("2d");
             ctx.drawImage(bmp, 0, 0);
             const at = (fx, fy) => Array.from(ctx.getImageData(Math.floor(fx * (bmp.width - 1)), Math.floor(fy * (bmp.height - 1)), 1, 1).data.slice(0, 3));
             entry.width = bmp.width; entry.height = bmp.height;
             entry.colors = { center: at(0.5, 0.5), topLeft: at(0.02, 0.02), bottom: at(0.5, 0.97) };
             bmp.close && bmp.close();
             push(entry);
           }, (err) => { entry.decodeError = String(err); push(entry); });
           return;
         }
         push(p);
       }),
     }).then(() => done(true), (e) => done(String(e)));`,
    event,
    keep,
  );
  if (r !== true) throw new Error(`listening to ${event}: ${r}`);
}

/** What captureEvents kept of `event` so far (payloads, oldest first). */
export async function events(app, event, since = 0) {
  const list = await app.session.run(`return (window.__func && window.__func[arguments[0]]) || [];`, event);
  return list.filter((e) => e.at >= since).map((e) => e.payload);
}

export async function clearEvents(app, event) {
  await app.session.run(`if (window.__func && window.__func[arguments[0]]) window.__func[arguments[0]].length = 0; return true;`, event);
}

/** An invoke that is expected to fail: its error text (or null if it worked). */
export async function invokeError(app, command, args = {}) {
  try {
    await app.invoke(command, args);
    return null;
  } catch (e) {
    return e.message;
  }
}

/** Is this a sealed object or chunk as the app writes them (version 1, nonce, ciphertext)? */
export function looksSealed(buf) {
  if (!buf || buf.length < 1 + 24 + 16 || buf[0] !== 1) return false;
  // Not JSON, and not a deflate stream (a chunk only compressed would inflate).
  try {
    JSON.parse(buf.toString("utf8"));
    return false;
  } catch {
    /* good */
  }
  // A chunk only compressed would inflate to something sizeable (random bytes
  // now and then "inflate" too, to a few bytes: that does not count).
  for (const part of [buf, buf.subarray(1), buf.subarray(25)]) {
    try {
      const out = zlib.inflateRawSync(part);
      if (out.length >= 64 && out.length >= part.length / 4) return false;
    } catch {
      /* good */
    }
  }
  return true;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * startApp, tried again when the engine was too slow to answer its first
 * call (the harness waits 30 s; a machine running many apps can take more).
 */
export async function startAppRetry(opts, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await startApp(opts);
    } catch (e) {
      if (i >= tries || !/did not answer engine\.info/.test(e.message)) throw e;
      console.log(`# ${opts.name}: the engine took over 30 s to start on this busy machine; starting again (${i})`);
    }
  }
}
