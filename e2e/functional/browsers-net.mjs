// A local stand-in for the parts of the internet the "browsers" tests reach,
// for one sandboxed app at a time.
//
// The engine (Node.js) fetches GitHub's release API, the browser archives,
// the tools, the GeoIP database and the public-IP echo services with fetch()
// or node:https. Started with NODE_USE_ENV_PROXY=1 and HTTPS_PROXY pointing
// here, and NODE_EXTRA_CA_CERTS naming a CA made for the run, those requests
// come through this proxy, which can:
// - answer the GitHub release API from a recording (GitHub allows 60 calls an
//   hour per IP without a token, shared by every agent on the machine), or
//   from a test's edited copy (a newer release, a missing digest...);
// - serve a release asset itself: corrupted, truncated, a small fake build;
// - pass real downloads through (optionally keeping a copy, so a second run
//   or a "repair" does not download 1.3 GB again);
// - answer "what is my IP" with an address the test chooses (GeoIP).
// Every other host is tunnelled untouched. Nothing here changes the app.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { root } from "./harness.mjs";

export const GITHUB_HOSTS = ["api.github.com", "github.com"];
export const IP_ECHO_HOSTS = [
  "api.ipify.org",
  "checkip.amazonaws.com",
  "ipinfo.io",
  "icanhazip.com",
  "ifconfig.co",
  "ipecho.net",
  "api6.ipify.org",
  "v6.ident.me",
];
/** camoucore's telemetry endpoint: answered here, never forwarded. */
export const TELEMETRY_HOSTS = ["api.camoufox.com"];
const INTERCEPT = new Set([...GITHUB_HOSTS, ...IP_ECHO_HOSTS, ...TELEMETRY_HOSTS]);

const resultsDir = path.join(root, "test-results", "functional");
/** Recorded GitHub API answers (small JSON files). */
export const defaultGhDir = process.env.BROWSERS_GH_CACHE ?? path.join(resultsDir, "browsers-gh");
/** Kept copies of downloaded assets: off unless BROWSERS_ASSET_CACHE names a folder. */
export const defaultAssetCache = process.env.BROWSERS_ASSET_CACHE || null;

function makeCerts(dir) {
  const run = (...args) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "3",
    "-subj", "/CN=camou-func browsers test CA", "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  run("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=camou-func intercept");
  fs.writeFileSync(
    path.join(dir, "leaf.ext"),
    [
      `subjectAltName=${[...INTERCEPT].map((h) => `DNS:${h}`).join(",")}`,
      "basicConstraints=CA:FALSE",
      "keyUsage=critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
    ].join("\n"),
  );
  run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "3", "-extfile", "leaf.ext");
  return {
    ca: path.join(dir, "ca.pem"),
    key: fs.readFileSync(path.join(dir, "leaf.key")),
    cert: fs.readFileSync(path.join(dir, "leaf.pem")),
  };
}

function safeName(s) {
  return s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 180);
}

/** GET over the real network (this test process has no proxy), following redirects. */
function upstreamGet(url, headers = {}, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { "User-Agent": "camou-func-tests", ...headers } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        resolve(upstreamGet(new URL(res.headers.location, url).toString(), {}, redirects - 1));
        return;
      }
      resolve(res);
    });
    req.on("error", reject);
    req.setTimeout(60_000, () => req.destroy(new Error(`upstream timeout for ${url}`)));
  });
}

async function readBody(res) {
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return Buffer.concat(chunks);
}

/**
 * Start the proxy. Options: ghDir (API recordings), assetCache (folder or
 * null), ghMaxAgeMs (re-ask GitHub when a recording is older; a failed ask
 * falls back to the recording).
 */
export async function fakeNet(opts = {}) {
  const ghDir = opts.ghDir ?? defaultGhDir;
  const assetCache = opts.assetCache === undefined ? defaultAssetCache : opts.assetCache;
  const ghMaxAgeMs = opts.ghMaxAgeMs ?? 6 * 3600_000;
  fs.mkdirSync(ghDir, { recursive: true });
  if (assetCache) fs.mkdirSync(assetCache, { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(resultsDir, "browsers-net-"));
  const certs = makeCerts(tmp);
  const secureContext = tls.createSecureContext({ key: certs.key, cert: certs.cert });

  /** Every request seen: { at, kind: "tunnel"|"intercept"|"plain", method, host, path, status, bytes }. */
  const requests = [];
  const apiOverrides = new Map(); // pathname -> (json) => json | { status, body }
  const routes = []; // { host, test(url), handle(req, res, url) }
  const live = new Set();
  const state = { fakeIp: null, liveApi: opts.liveApi ?? true };

  const note = (entry) => {
    const e = { at: Date.now(), ...entry };
    requests.push(e);
    return e;
  };

  /** The recorded (or freshly fetched) API answer for a path, or null. */
  async function apiRecorded(pathAndQuery) {
    const file = path.join(ghDir, `${safeName(`api.github.com${pathAndQuery}`)}.json`);
    let stat = null;
    try {
      stat = fs.statSync(file);
    } catch {
      /* none yet */
    }
    const fresh = stat && Date.now() - stat.mtimeMs < ghMaxAgeMs;
    if (!fresh && state.liveApi) {
      try {
        const res = await upstreamGet(`https://api.github.com${pathAndQuery}`, { Accept: "application/vnd.github+json" });
        const body = await readBody(res);
        if (res.statusCode === 200) {
          fs.writeFileSync(file, body);
          return { status: 200, body: JSON.parse(body.toString("utf8")), source: "live" };
        }
        if (!stat) return { status: res.statusCode, raw: body, headers: res.headers, source: "live-error" };
      } catch (e) {
        if (!stat) return { status: 502, raw: Buffer.from(JSON.stringify({ message: `upstream: ${e.message}` })), source: "error" };
      }
    }
    if (!stat) return null;
    return { status: 200, body: JSON.parse(fs.readFileSync(file, "utf8")), source: fresh ? "recorded" : "stale-recording" };
  }

  async function serveApi(req, res, url) {
    const key = url.pathname + url.search;
    const override = apiOverrides.get(url.pathname) ?? apiOverrides.get("*");
    const rec = await apiRecorded(key);
    let status = rec?.status ?? 404;
    let statusText;
    let extraHeaders = {};
    let payload;
    if (override) {
      const out = await override(rec?.status === 200 ? structuredClone(rec.body) : null, url);
      if (out && typeof out === "object" && "status" in out && "body" in out && !Array.isArray(out)) {
        status = out.status;
        statusText = out.statusText;
        extraHeaders = out.headers ?? {};
        payload = typeof out.body === "string" ? out.body : JSON.stringify(out.body);
      } else {
        status = 200;
        payload = JSON.stringify(out);
      }
    } else if (rec?.status === 200) {
      payload = JSON.stringify(rec.body);
    } else if (rec) {
      payload = rec.raw?.toString("utf8") ?? "";
    } else {
      payload = JSON.stringify({ message: "Not Found" });
    }
    const body = Buffer.from(payload);
    const headers = { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length, ...extraHeaders };
    if (statusText) res.writeHead(status, statusText, headers);
    else res.writeHead(status, headers);
    res.end(body);
    return status;
  }

  /** A release asset: from the kept copy, else from GitHub (kept while it streams). */
  async function serveAsset(req, res, url) {
    const file = path.join(assetCache, `${crypto.createHash("sha1").update(url.pathname).digest("hex")}-${safeName(path.basename(url.pathname))}`);
    if (fs.existsSync(file)) {
      const size = fs.statSync(file).size;
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": size });
      await new Promise((resolve) => {
        const rs = fs.createReadStream(file);
        rs.pipe(res);
        res.on("close", () => {
          rs.destroy();
          resolve();
        });
      });
      return { status: 200, bytes: size, cached: true };
    }
    const up = await upstreamGet(`https://github.com${url.pathname}${url.search}`);
    if (up.statusCode !== 200) {
      const body = await readBody(up);
      res.writeHead(up.statusCode, { "Content-Type": up.headers["content-type"] ?? "text/plain", "Content-Length": body.length });
      res.end(body);
      return { status: up.statusCode, bytes: body.length };
    }
    const total = Number(up.headers["content-length"] ?? 0);
    res.writeHead(200, { "Content-Type": "application/octet-stream", ...(total ? { "Content-Length": total } : {}) });
    const part = `${file}.part-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    const out = fs.createWriteStream(part);
    let bytes = 0;
    return await new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        out.end(() => {
          if (ok && (!total || bytes === total)) fs.renameSync(part, file);
          else fs.rmSync(part, { force: true });
          resolve({ status: 200, bytes, cached: false });
        });
      };
      up.on("data", (c) => {
        bytes += c.length;
        out.write(c);
        if (!res.write(c)) {
          up.pause();
          res.once("drain", () => up.resume());
        }
      });
      up.on("end", () => {
        res.end();
        finish(true);
      });
      up.on("error", () => {
        res.destroy();
        finish(false);
      });
      // The client went away (a cancelled download): stop downloading too.
      res.on("close", () => {
        if (!res.writableFinished) {
          up.destroy();
          finish(false);
        }
      });
    });
  }

  /** Pass a request on to the real host, unchanged. */
  function forward(req, res, url, secure) {
    return new Promise((resolve) => {
      const headers = { ...req.headers };
      delete headers["proxy-connection"];
      delete headers["proxy-authorization"];
      const mod = secure ? https : http;
      const up = mod.request(
        { host: url.hostname, port: url.port || (secure ? 443 : 80), method: req.method, path: url.pathname + url.search, headers },
        (ures) => {
          res.writeHead(ures.statusCode ?? 502, ures.headers);
          ures.pipe(res);
          ures.on("end", () => resolve({ status: ures.statusCode }));
          ures.on("error", () => resolve({ status: ures.statusCode }));
        },
      );
      up.on("error", (e) => {
        if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
        res.end(`upstream error: ${e.message}`);
        resolve({ status: 502 });
      });
      res.on("close", () => up.destroy());
      req.pipe(up);
    });
  }

  async function handle(req, res, secure) {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    const url = new URL(req.url.startsWith("http") ? req.url : `${secure ? "https" : "http"}://${host}${req.url}`);
    const entry = note({ kind: "intercept", method: req.method, host, path: url.pathname + url.search });
    try {
      for (const r of routes) {
        if (r.host === host && r.test(url)) {
          entry.route = r.name;
          const out = await r.handle(req, res, url);
          entry.status = out?.status ?? res.statusCode;
          entry.bytes = out?.bytes;
          return;
        }
      }
      if (host === "api.github.com") {
        entry.status = await serveApi(req, res, url);
        return;
      }
      if (IP_ECHO_HOSTS.includes(host) && state.fakeIp) {
        const body = Buffer.from(`${state.fakeIp}\n`);
        res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": body.length });
        res.end(body);
        entry.status = 200;
        entry.fake = true;
        return;
      }
      if (TELEMETRY_HOSTS.includes(host)) {
        entry.body = (await readBody(req)).toString("utf8").slice(0, 4000);
        res.writeHead(204);
        res.end();
        entry.status = 204;
        return;
      }
      if (host === "github.com" && assetCache && req.method === "GET" && /\/releases\/(latest\/)?download\//.test(url.pathname)) {
        const out = await serveAsset(req, res, url);
        Object.assign(entry, out);
        return;
      }
      const out = await forward(req, res, url, secure);
      entry.status = out.status;
    } catch (e) {
      entry.error = e.message;
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
      res.end(`fake net: ${e.message}`);
    }
  }

  const inner = http.createServer((req, res) => void handle(req, res, req.socket.encrypted === true));
  inner.timeout = 0;
  inner.requestTimeout = 0;
  inner.on("clientError", (_e, sock) => sock.destroy());

  const server = http.createServer((req, res) => {
    // A plain proxy request ("GET http://host/path").
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    if (INTERCEPT.has(url.hostname)) {
      req.headers.host = url.host;
      void handle(req, res, false);
      return;
    }
    const entry = note({ kind: "plain", method: req.method, host: url.hostname, path: url.pathname });
    void forward(req, res, url, false).then((o) => (entry.status = o.status));
  });
  server.timeout = 0;
  server.requestTimeout = 0;
  server.on("clientError", (_e, sock) => sock.destroy());
  server.on("connection", (s) => {
    live.add(s);
    s.on("close", () => live.delete(s));
  });
  server.on("connect", (req, socket, head) => {
    const [host, portText] = req.url.split(/:(?=\d+$)/);
    const port = Number(portText) || 443;
    const h = host.replace(/^\[|\]$/g, "").toLowerCase();
    socket.on("error", () => {});
    if (INTERCEPT.has(h)) {
      note({ kind: "connect", host: h, port, intercepted: true });
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) socket.unshift(head);
      let stream = socket;
      if (port !== 80) {
        stream = new tls.TLSSocket(socket, { isServer: true, secureContext, ALPNProtocols: ["http/1.1"] });
        stream.on("error", () => socket.destroy());
      }
      live.add(stream);
      stream.on("close", () => live.delete(stream));
      inner.emit("connection", stream);
      return;
    }
    const entry = note({ kind: "tunnel", host: h, port });
    const up = net.connect(port, h, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    live.add(up);
    up.on("close", () => live.delete(up));
    up.on("error", (e) => {
      entry.error = e.message;
      if (!socket.destroyed) socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    socket.on("close", () => up.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;

  return {
    port,
    url,
    caFile: certs.ca,
    requests,
    /** Environment for startApp({ env }): the engine's fetch goes through here. */
    env: {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: url,
      HTTP_PROXY: url,
      NO_PROXY: "127.0.0.1,localhost,::1",
      NODE_EXTRA_CA_CERTS: certs.ca,
    },
    /** Replace an API answer ("*": every path): fn(recordedJson, url) returns JSON, or { status, statusText, headers, body }. */
    api(pathname, fn) {
      apiOverrides.set(pathname, fn);
    },
    clearApi() {
      apiOverrides.clear();
    },
    /** The recorded (or live) answer of a GitHub API path, as JSON. */
    async recorded(pathname) {
      const r = await apiRecorded(pathname);
      if (!r || r.status !== 200) throw new Error(`no GitHub answer for ${pathname} (status ${r?.status}; rate limit?)`);
      return r.body;
    },
    /** Serve matching requests yourself: handle(req, res, url) => { status, bytes }. */
    route(name, host, test, handle) {
      const r = { name, host, test, handle };
      routes.unshift(r);
      return () => routes.splice(routes.indexOf(r), 1);
    },
    clearRoutes() {
      routes.length = 0;
    },
    set fakeIp(ip) {
      state.fakeIp = ip;
    },
    get fakeIp() {
      return state.fakeIp;
    },
    set liveApi(v) {
      state.liveApi = v;
    },
    /** Requests to `host` (and a path matching `re`) since index `from`. */
    seen(host, re = /./, from = 0) {
      return requests.slice(from).filter((r) => r.host === host && (r.path === undefined || re.test(r.path ?? "")) && r.kind !== "connect");
    },
    async close() {
      for (const s of live) s.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
      inner.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

/* --------------------------------------------------------------- releases */

/** Where camoucore looks for each engine's releases. */
export const RELEASE_API = {
  camoucat: "/repos/daijro/camoucat/releases",
  camouwolf: "/repos/CamouBrowser/camouwolf/releases",
};
export const ASSET_PREFIX = { camoucat: "camoucat", camouwolf: "camouwolf" };

/**
 * A release object like GitHub's, holding one Linux x86_64 asset (and an
 * optional .sha256 sidecar) for `id` ("159.0-beta.90", "158.0.8127.99-1").
 */
export function fakeRelease(engine, id, { size, sha256 = null, prerelease = false, sidecar = false, repo } = {}) {
  const r = repo ?? RELEASE_API[engine].split("/").slice(2, 4).join("/");
  const name = `${ASSET_PREFIX[engine]}-${id}-lin.x86_64.zip`;
  const base = `https://github.com/${r}/releases/download/v${id}`;
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const asset = (n, s, digest) => ({
    id: Math.floor(Math.random() * 1e9),
    name: n,
    size: s,
    digest,
    content_type: "application/zip",
    state: "uploaded",
    created_at: now,
    updated_at: now,
    browser_download_url: `${base}/${n}`,
  });
  const assets = [asset(name, size, sha256 ? `sha256:${sha256}` : null)];
  if (sidecar) assets.push(asset(`${name}.sha256`, 90, null));
  return {
    id: Math.floor(Math.random() * 1e9),
    tag_name: `v${id}`,
    name: `v${id}`,
    draft: false,
    prerelease,
    created_at: now,
    published_at: now,
    assets,
  };
}

/** The asset URL path GitHub would serve for a fake release. */
export function assetPath(engine, id) {
  const r = RELEASE_API[engine].split("/").slice(2, 4).join("/");
  return `/${r}/releases/download/v${id}/${ASSET_PREFIX[engine]}-${id}-lin.x86_64.zip`;
}

/** Answer one asset path with these bytes (or a custom writer). */
export function serveBytes(net, pathname, bytes, { contentLength, cutAt, chunked = false } = {}) {
  return net.route(`bytes:${pathname}`, "github.com", (u) => u.pathname === pathname, (req, res) => {
    const headers = { "Content-Type": "application/octet-stream" };
    if (!chunked) headers["Content-Length"] = contentLength ?? bytes.length;
    res.writeHead(200, headers);
    if (cutAt !== undefined) {
      // Send part of it, then drop the connection.
      res.write(bytes.subarray(0, cutAt), () => setTimeout(() => res.socket?.destroy(), 200));
      return { status: 200, bytes: cutAt };
    }
    res.end(bytes);
    return { status: 200, bytes: bytes.length };
  });
}

export function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}
