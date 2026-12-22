// Helpers for the fingerprint area's functional tests: what a page can read
// of the identity, what the app stored, and what camoucore really handed the
// browser at launch (the CAMOU_CONFIG_<n> chunks of its environment).

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { processesUnder, waitUntil } from "./harness.mjs";

/** The stored fpgen record (or {$preset}) of a profile. */
export function record(app, id) {
  return JSON.parse(fs.readFileSync(path.join(app.data, "profiles", id, "fingerprint.json"), "utf8"));
}

export function profileFile(app, id, name) {
  return path.join(app.data, "profiles", id, name);
}

/** Browser processes of a profile: their command line names its data folder. */
export function browserPids(app, id) {
  const dir = path.join(app.data, "profiles", id);
  return processesUnder(app.work).filter((pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(dir);
    } catch {
      return false;
    }
  });
}

function environOf(pid) {
  try {
    return Object.fromEntries(
      fs
        .readFileSync(`/proc/${pid}/environ`, "utf8")
        .split("\0")
        .filter(Boolean)
        .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
    );
  } catch {
    return null;
  }
}

/** The main browser process of a running profile: the one with no browser parent. */
export function mainBrowserPid(app, id) {
  const pids = browserPids(app, id);
  const ppid = (pid) => {
    try {
      return Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[1]);
    } catch {
      return 0;
    }
  };
  const set = new Set(pids);
  return pids.find((p) => !set.has(ppid(p)) && environOf(p)?.CAMOU_CONFIG_1 !== undefined) ?? pids.find((p) => !set.has(ppid(p))) ?? null;
}

/**
 * The config camoucore built at launch, as the browser received it
 * (CAMOU_CONFIG_1..N), plus TZ/LANGUAGE and the command line.
 */
export function launchConfig(app, id) {
  const pid = mainBrowserPid(app, id);
  if (!pid) return null;
  const env = environOf(pid) ?? {};
  const keys = Object.keys(env)
    .filter((k) => /^CAMOU_CONFIG_\d+$/.test(k))
    .sort((a, b) => Number(a.split("_")[2]) - Number(b.split("_")[2]));
  let config = null;
  if (keys.length) {
    try {
      config = JSON.parse(keys.map((k) => env[k]).join(""));
    } catch {
      config = null;
    }
  }
  const prefKeys = Object.keys(env)
    .filter((k) => /^CAMOU_PREFS_\d+$/.test(k))
    .sort((a, b) => Number(a.split("_")[2]) - Number(b.split("_")[2]));
  let prefs = null;
  if (prefKeys.length) {
    try {
      prefs = JSON.parse(prefKeys.map((k) => env[k]).join(""));
    } catch {
      prefs = null;
    }
  }
  const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  return { pid, config, prefs, tz: env.TZ ?? null, language: env.LANGUAGE ?? null, fontconfig: env.FONTCONFIG_FILE ?? null, cmdline };
}

/** Font families installed on this machine (fc-list). */
export function hostFonts() {
  try {
    return [
      ...new Set(
        execFileSync("fc-list", [":", "family"], { encoding: "utf8" })
          .split("\n")
          .map((l) => l.split(",")[0].trim())
          .filter(Boolean),
      ),
    ];
  } catch {
    return [];
  }
}

/**
 * The probe a page runs on itself (in the page's own world, as a site's
 * script would). `fonts`: families to test by text width against the three
 * generic fallbacks.
 */
const probeInPage = async function ({ fonts, voicesWaitMs, geo, webrtc }) {
      const out = {};
      const nav = navigator;
      const hex = async (data) => {
        const buf = typeof data === "string" ? new TextEncoder().encode(data) : data;
        const d = await crypto.subtle.digest("SHA-256", buf);
        return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
      };
      out.userAgent = nav.userAgent;
      out.appVersion = nav.appVersion;
      out.platform = nav.platform;
      out.oscpu = nav.oscpu ?? null;
      out.vendor = nav.vendor;
      out.hardwareConcurrency = nav.hardwareConcurrency;
      out.deviceMemory = nav.deviceMemory ?? null;
      out.language = nav.language;
      out.languages = [...nav.languages];
      out.maxTouchPoints = nav.maxTouchPoints;
      out.webdriver = nav.webdriver;
      if (nav.userAgentData) {
        const d = nav.userAgentData;
        let high = null;
        try {
          high = await d.getHighEntropyValues(["architecture", "bitness", "model", "platformVersion", "fullVersionList", "uaFullVersion", "wow64"]);
        } catch (e) {
          high = { error: String(e) };
        }
        out.uaData = { brands: d.brands.map((b) => ({ brand: b.brand, version: b.version })), mobile: d.mobile, platform: d.platform, high };
      } else out.uaData = null;
      out.screen = {
        width: screen.width,
        height: screen.height,
        availWidth: screen.availWidth,
        availHeight: screen.availHeight,
        availLeft: screen.availLeft ?? null,
        availTop: screen.availTop ?? null,
        colorDepth: screen.colorDepth,
        pixelDepth: screen.pixelDepth,
      };
      out.window = {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        screenX: window.screenX,
        screenY: window.screenY,
        devicePixelRatio: window.devicePixelRatio,
      };
      const ro = Intl.DateTimeFormat().resolvedOptions();
      out.timezone = ro.timeZone;
      out.intlLocale = ro.locale;
      out.tzOffset = new Date().getTimezoneOffset();
      out.tzOffsetJan = new Date(Date.UTC(2026, 0, 15, 12)).getTimezoneOffset();
      out.tzOffsetJul = new Date(Date.UTC(2026, 6, 15, 12)).getTimezoneOffset();
      // WebGL: names, a few parameters and a rendered hash.
      const webgl = (kind) => {
        try {
          const c = document.createElement("canvas");
          c.width = 64;
          c.height = 64;
          const gl = c.getContext(kind, { preserveDrawingBuffer: true });
          if (!gl) return null;
          const ext = gl.getExtension("WEBGL_debug_renderer_info");
          const p = (k) => {
            const v = gl.getParameter(k);
            return v && typeof v === "object" && "length" in v ? [...v] : v;
          };
          const info = {
            vendor: gl.getParameter(gl.VENDOR),
            renderer: gl.getParameter(gl.RENDERER),
            unmaskedVendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null,
            unmaskedRenderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
            version: gl.getParameter(gl.VERSION),
            shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
            maxTextureSize: p(gl.MAX_TEXTURE_SIZE),
            maxRenderbufferSize: p(gl.MAX_RENDERBUFFER_SIZE),
            maxViewportDims: p(gl.MAX_VIEWPORT_DIMS),
            maxVertexAttribs: p(gl.MAX_VERTEX_ATTRIBS),
            maxVertexUniformVectors: p(gl.MAX_VERTEX_UNIFORM_VECTORS),
            maxFragmentUniformVectors: p(gl.MAX_FRAGMENT_UNIFORM_VECTORS),
            maxTextureImageUnits: p(gl.MAX_TEXTURE_IMAGE_UNITS),
            aliasedLineWidthRange: p(gl.ALIASED_LINE_WIDTH_RANGE),
            aliasedPointSizeRange: p(gl.ALIASED_POINT_SIZE_RANGE),
            extensions: (gl.getSupportedExtensions() || []).slice().sort(),
          };
          // A gradient triangle, read back.
          const vs = gl.createShader(gl.VERTEX_SHADER);
          gl.shaderSource(vs, "attribute vec2 p;varying vec2 v;void main(){v=p;gl_Position=vec4(p,0.,1.);}");
          gl.compileShader(vs);
          const fs = gl.createShader(gl.FRAGMENT_SHADER);
          gl.shaderSource(fs, "precision mediump float;varying vec2 v;void main(){gl_FragColor=vec4(v*0.5+0.5,0.25,1.);}");
          gl.compileShader(fs);
          const prog = gl.createProgram();
          gl.attachShader(prog, vs);
          gl.attachShader(prog, fs);
          gl.linkProgram(prog);
          gl.useProgram(prog);
          const b = gl.createBuffer();
          gl.bindBuffer(gl.ARRAY_BUFFER, b);
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.9, -0.9, 0.9, -0.7, 0.1, 0.95]), gl.STATIC_DRAW);
          const loc = gl.getAttribLocation(prog, "p");
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
          gl.clearColor(0.1, 0.2, 0.3, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          const px = new Uint8Array(64 * 64 * 4);
          gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
          info.pixels = px;
          return info;
        } catch (e) {
          return { error: String(e) };
        }
      };
      for (const kind of ["webgl", "webgl2"]) {
        const info = webgl(kind);
        if (info?.pixels) info.renderHash = await hex(info.pixels);
        if (info) delete info.pixels;
        out[kind] = info;
      }
      // Canvas 2D.
      const canvasData = () => {
        const c = document.createElement("canvas");
        c.width = 240;
        c.height = 60;
        const x = c.getContext("2d");
        x.textBaseline = "top";
        x.font = "16px Arial";
        x.fillStyle = "#f60";
        x.fillRect(100, 1, 62, 20);
        x.fillStyle = "#069";
        x.fillText("Camou fingerprint \u{1F600} 123", 2, 15);
        x.fillStyle = "rgba(102, 204, 0, 0.7)";
        x.fillText("Camou fingerprint \u{1F600} 123", 4, 17);
        x.beginPath();
        x.arc(50, 30, 20, 0, Math.PI * 2, true);
        x.closePath();
        x.fill();
        return c.toDataURL();
      };
      // The same, split: shapes only, and text only (tells pixel noise from font changes).
      const canvasPart = (part) => {
        const c = document.createElement("canvas");
        c.width = 240;
        c.height = 60;
        const x = c.getContext("2d");
        if (part === "shapes") {
          x.fillStyle = "#f60";
          x.fillRect(100, 1, 62, 20);
          x.fillStyle = "rgba(102, 204, 0, 0.7)";
          x.beginPath();
          x.arc(50, 30, 20, 0, Math.PI * 2, true);
          x.closePath();
          x.fill();
        } else {
          x.textBaseline = "top";
          x.font = "16px Arial";
          x.fillStyle = "#069";
          x.fillText("Camou fingerprint 123", 2, 15);
        }
        return c.toDataURL();
      };
      out.canvasShapesHash = await hex(canvasPart("shapes"));
      out.canvasTextHash = await hex(canvasPart("text"));
      out.canvasHash = await hex(canvasData());
      out.canvasHashAgain = await hex(canvasData());
      await new Promise((r) => setTimeout(r, 300));
      out.canvasHashLate = await hex(canvasData());
      // Audio (OfflineAudioContext, as fingerprinting scripts do).
      try {
        const ctx = new OfflineAudioContext(1, 5000, 44100);
        const osc = ctx.createOscillator();
        osc.type = "triangle";
        osc.frequency.value = 10000;
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -50;
        comp.knee.value = 40;
        comp.ratio.value = 12;
        comp.attack.value = 0;
        comp.release.value = 0.25;
        osc.connect(comp);
        comp.connect(ctx.destination);
        osc.start(0);
        const buf = await ctx.startRendering();
        const data = buf.getChannelData(0);
        let sum = 0;
        for (let i = 4500; i < 5000; i++) sum += Math.abs(data[i]);
        out.audioSum = sum;
        out.audioHash = await hex(new Uint8Array(data.buffer.slice(0)));
      } catch (e) {
        out.audioSum = null;
        out.audioHash = `error: ${e}`;
      }
      try {
        const ac = new AudioContext();
        out.audioSampleRate = ac.sampleRate;
        await ac.close();
      } catch {
        out.audioSampleRate = null;
      }
      // Speech voices (they may arrive after a voiceschanged event).
      if ("speechSynthesis" in window) {
        // The list fills in over time (Linux speech-dispatcher grids have ~15000
        // voices): wait until it stops growing.
        let voices = speechSynthesis.getVoices();
        const start = Date.now();
        let last = voices.length;
        let stableSince = Date.now();
        while (Date.now() - start < voicesWaitMs) {
          await new Promise((r) => setTimeout(r, 150));
          voices = speechSynthesis.getVoices();
          if (voices.length !== last) {
            last = voices.length;
            stableSince = Date.now();
          } else if (voices.length ? Date.now() - stableSince > 1000 : Date.now() - start > 2500) break;
        }
        const list = voices.map((v) => ({ name: v.name, lang: v.lang, default: v.default, localService: v.localService, voiceURI: v.voiceURI }));
        out.voices = list.length > 300 ? { count: list.length, hash: await hex(JSON.stringify(list)) } : list;
      } else out.voices = null;
      // Media devices (no permission: kinds and ids only).
      try {
        const list = await navigator.mediaDevices.enumerateDevices();
        out.mediaDevices = list.map((d) => ({ kind: d.kind, deviceId: d.deviceId, groupId: d.groupId, label: d.label }));
      } catch (e) {
        out.mediaDevices = { error: String(e) };
      }
      // Geolocation (only when asked: a prompt would hang a page that is not granted).
      if (geo) {
        try {
          out.geoPermission = navigator.permissions ? (await navigator.permissions.query({ name: "geolocation" })).state : null;
        } catch (e) {
          out.geoPermission = `error: ${e}`;
        }
        if (!("geolocation" in navigator)) out.geo = { error: "no navigator.geolocation" };
        else
          out.geo = await new Promise((resolve) => {
            const t = setTimeout(() => resolve({ error: "timeout" }), 8000);
            navigator.geolocation.getCurrentPosition(
              (p) => {
                clearTimeout(t);
                resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy });
              },
              (e) => {
                clearTimeout(t);
                resolve({ error: `code ${e.code}: ${e.message}` });
              },
              { timeout: 7000 },
            );
          });
      }
      // WebRTC: the ICE candidates a page gathers with no STUN server.
      if (webrtc) {
        if (typeof RTCPeerConnection !== "function") out.webrtc = { available: false, candidates: [] };
        else {
          const candidates = [];
          try {
            const pc = new RTCPeerConnection({ iceServers: [] });
            pc.createDataChannel("probe");
            pc.onicecandidate = (e) => {
              if (e.candidate && e.candidate.candidate) candidates.push(e.candidate.candidate);
            };
            await pc.setLocalDescription(await pc.createOffer());
            const end = Date.now() + 4000;
            while (pc.iceGatheringState !== "complete" && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
            const sdp = pc.localDescription ? pc.localDescription.sdp : "";
            for (const line of sdp.split("\n")) if (line.startsWith("a=candidate:")) candidates.push(line.slice(2).trim());
            pc.close();
            out.webrtc = { available: true, candidates: [...new Set(candidates)] };
          } catch (e) {
            out.webrtc = { available: true, error: String(e), candidates };
          }
        }
      }
      // Fonts by text width.
      const span = document.createElement("span");
      span.style.cssText = "position:absolute;left:-9999px;top:0;font-size:72px;white-space:nowrap;";
      span.textContent = "mmmmmmmmmmlliWwQ@#1";
      document.body.appendChild(span);
      const bases = ["monospace", "sans-serif", "serif"];
      const widthOf = (family) => {
        span.style.fontFamily = family;
        return `${span.offsetWidth}x${span.offsetHeight}`;
      };
      const base = Object.fromEntries(bases.map((b) => [b, widthOf(b)]));
      out.fonts = {};
      for (const f of fonts) {
        out.fonts[f] = bases.some((b) => widthOf(`"${f}", ${b}`) !== base[b]);
      }
      span.remove();
      out.fontsCheck = {};
      for (const f of fonts) {
        try {
          out.fontsCheck[f] = document.fonts.check(`16px "${f}"`);
        } catch {
          out.fontsCheck[f] = null;
        }
      }
      return out;
    };

/** Routes for webServer(): /probe runs the probe and writes the JSON into #out. */
export function probeRoutes() {
  return {
    "/probe": (req, res) => {
      const q = new URL(req.url, "http://x").searchParams;
      const opts = { fonts: JSON.parse(q.get("fonts") || "[]"), voicesWaitMs: Number(q.get("voicesWaitMs") || 8000), geo: q.get("geo") === "1", webrtc: q.get("webrtc") === "1" };
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>probe</title></head><body><pre id="out"></pre><script>
(${probeInPage.toString()})(${JSON.stringify(opts)}).then(
  (r) => { const o = document.getElementById("out"); o.textContent = JSON.stringify(r); o.dataset.done = "1"; },
  (e) => { const o = document.getElementById("out"); o.textContent = JSON.stringify({ probeError: String(e && e.stack || e) }); o.dataset.done = "1"; });
</script></body></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    },
  };
}

/** A 2x2 PNG, and a page that shows it and reports whether it loaded. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==", "base64");
export function imageRoutes() {
  return {
    "/pixel.png": (req, res) => {
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      res.end(PNG);
    },
    "/imgpage": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><html><head><title>img</title></head><body><img id="i" src="/pixel.png?${Date.now()}"><pre id="out"></pre><script>
const img = document.getElementById("i");
const done = () => { const o = document.getElementById("out"); o.textContent = JSON.stringify({ complete: img.complete, naturalWidth: img.naturalWidth }); o.dataset.done = "1"; };
img.addEventListener("load", done); img.addEventListener("error", done); setTimeout(done, 5000);
</script></body></html>`);
    },
  };
}

/** Open the probe page in `page` and return what it read. */
export async function probe(page, base, { fonts = [], voicesWaitMs = 8000, geo = false, webrtc = false, path: p = "/probe", tag = "" } = {}) {
  const url = `${base}${p}?fonts=${encodeURIComponent(JSON.stringify(fonts))}&voicesWaitMs=${voicesWaitMs}&geo=${geo ? 1 : 0}&webrtc=${webrtc ? 1 : 0}&tag=${encodeURIComponent(tag)}`;
  await page.goto(url, { waitUntil: "load", timeout: 60_000 });
  await page.waitForSelector("#out[data-done='1']", { state: "attached", timeout: 120_000 });
  const r = JSON.parse(await page.textContent("#out"));
  if (r.probeError) throw new Error(`the probe failed in the page: ${r.probeError}`);
  return r;
}

/** Stable parts of a probe, to compare two runs of the same identity. */
export function stableView(p) {
  const strip = (w) => (w && !w.error ? { ...w } : w);
  return {
    userAgent: p.userAgent,
    appVersion: p.appVersion,
    platform: p.platform,
    oscpu: p.oscpu,
    hardwareConcurrency: p.hardwareConcurrency,
    deviceMemory: p.deviceMemory,
    languages: p.languages,
    uaData: p.uaData,
    screen: p.screen,
    devicePixelRatio: p.window.devicePixelRatio,
    timezone: p.timezone,
    webgl: strip(p.webgl),
    webgl2: strip(p.webgl2),
    canvasHash: p.canvasHash,
    audioSum: p.audioSum,
    audioHash: p.audioHash,
    voices: p.voices,
    mediaDevices: Array.isArray(p.mediaDevices) ? p.mediaDevices.map((d) => ({ kind: d.kind, deviceId: d.deviceId, groupId: d.groupId })) : p.mediaDevices,
    fonts: p.fonts,
  };
}

/** Keys whose values differ between two plain objects (one level deep, JSON-compared). */
export function diffKeys(a, b) {
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  return [...keys].filter((k) => JSON.stringify(a?.[k]) !== JSON.stringify(b?.[k]));
}

/**
 * Listen to app events in the window (Tauri's event plugin); the events
 * collect in window.__fpEvents. Call again after a restart.
 */
export async function listen(app, events) {
  await app.session.run(
    `window.__fpEvents = window.__fpEvents || [];
     for (const name of arguments[0]) {
       const cb = window.__TAURI_INTERNALS__.transformCallback((e) => window.__fpEvents.push({ event: e.event, payload: e.payload, at: Date.now() }));
       window.__TAURI_INTERNALS__.invoke("plugin:event|listen", { event: name, target: { kind: "Any" }, handler: cb });
     }
     return true;`,
    events,
  );
}

export async function events(app, name) {
  const list = (await app.session.run("return window.__fpEvents || [];")) ?? [];
  return name ? list.filter((e) => e.event === name) : list;
}

export function sha(s) {
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
}

/** Wait until a profile is closed according to the app. */
export async function waitClosed(app, id, ms = 90_000) {
  await waitUntil(async () => !(await app.profile(id)).running, `profile ${id} to close`, ms);
}

export function log(...args) {
  if (process.env.FP_VERBOSE) console.log(...args);
}

/**
 * startApp, again when the engine was too slow to answer its first call
 * (seen under load: "the engine did not answer engine.info in 30 s").
 */
export async function startAppRetry(startApp, opts, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await startApp(opts);
    } catch (e) {
      if (i >= tries || !/did not answer engine\.info|tauri-driver|session/i.test(String(e.message))) throw e;
      console.log(`# startApp attempt ${i} failed (${String(e.message).split("\n")[0]}); retrying`);
    }
  }
}

/**
 * Quit as the tray's Quit does and let the app end by itself (the harness's
 * App.quit() ends the WebDriver session at once, which kills the app before
 * it has closed its browsers). Returns whether it ended on its own and when.
 */
export async function quitGracefully(app, ms = 90_000) {
  const t = Date.now();
  await app.session.run("window.__TAURI_INTERNALS__.invoke('quit_app'); return true;").catch(() => {});
  await waitUntil(() => !app.appPids().length, "the app to end by itself", ms).catch(() => {});
  const ended = !app.appPids().length;
  await app.session.end().catch(() => {});
  app.session = null;
  return { ended, ms: Date.now() - t };
}
