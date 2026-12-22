// Helpers for the "browsers" functional tests: the window's events, the
// sandbox's processes and their environment, small zip archives.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { processesUnder, startApp, waitUntil } from "./harness.mjs";

/**
 * startApp, again (up to 3 tries) when the engine is slow to answer its first call: on
 * this machine the engine's modules load from a shared spinning disk, and a
 * cold start next to other test runs sometimes takes over the 30 s allowed.
 */
export async function startAppRetry(opts, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await startApp(opts);
    } catch (e) {
      if (i >= attempts || !/did not answer engine\.info/.test(e.message)) throw e;
      console.log(`app start ${i}: ${e.message.split("\n")[0]}; trying again`);
    }
  }
}

/**
 * Record the app's events in the window (as the UI receives them). Call
 * again after app.restart(): the window is new.
 */
export async function recordEvents(app, names = ["engine://event", "engine://status", "browsers://updates"]) {
  await app.session.runAsync(
    `const done = arguments[arguments.length - 1];
     window.__btEvents = window.__btEvents || [];
     const I = window.__TAURI_INTERNALS__;
     Promise.all(arguments[0].map((event) => I.invoke("plugin:event|listen", {
       event, target: { kind: "Any" },
       handler: I.transformCallback((e) => window.__btEvents.push({ at: Date.now(), event, payload: e.payload })),
     }))).then(() => done(true), (e) => done(String(e)));`,
    names,
  );
}

/** Events recorded so far (and forget them). */
export async function takeEvents(app) {
  return (await app.session.run("const e = window.__btEvents || []; window.__btEvents = []; return e;")) ?? [];
}

/** Keeps every event taken from the window, for later searches. */
export class EventLog {
  constructor(app) {
    this.app = app;
    this.all = [];
  }
  async start(names) {
    await recordEvents(this.app, names);
    return this;
  }
  /** Take what the window has so far; returns the index where later events start. */
  async mark() {
    await this.poll();
    return this.all.length;
  }
  async poll() {
    const got = await takeEvents(this.app);
    this.all.push(...got);
    return got;
  }
  /** Wait for an event matching `pred` (payload, event name) and return it. */
  async waitFor(pred, what, timeoutMs = 60_000, from = 0) {
    let hit = null;
    await waitUntil(
      async () => {
        await this.poll();
        hit = this.all.slice(from).find((e) => pred(e.payload, e.event)) ?? null;
        return hit !== null;
      },
      what,
      timeoutMs,
      500,
    );
    return hit;
  }
  /** Payloads of the events taken so far (from index `from`) that match `pred`. */
  payloads(pred, from = 0) {
    return this.all.slice(from).filter((e) => pred(e.payload, e.event)).map((e) => e.payload);
  }
}

/** Keep the text of every toast the window shows (they vanish after a few seconds). */
export async function recordToasts(app) {
  await app.session.run(
    `if (window.__btToastObs) return true;
     window.__btToasts = [];
     const seen = new WeakSet();
     const scan = () => {
       const box = document.querySelector('[aria-live="polite"]');
       if (!box) return;
       for (const el of box.children) {
         if (seen.has(el)) continue;
         seen.add(el);
         window.__btToasts.push({ at: Date.now(), text: el.innerText.trim() });
       }
     };
     window.__btToastObs = new MutationObserver(scan);
     window.__btToastObs.observe(document.body, { childList: true, subtree: true });
     scan();
     return true;`,
  );
}

export async function toasts(app) {
  return (await app.session.run("return window.__btToasts || [];")) ?? [];
}

/** Wait for a toast whose text matches `re`; returns its text. */
export async function waitToast(app, re, what, timeoutMs = 30_000) {
  let hit = null;
  await waitUntil(
    async () => {
      hit = (await toasts(app)).find((t) => re.test(t.text)) ?? null;
      return hit !== null;
    },
    what ?? `a toast matching ${re}`,
    timeoutMs,
    300,
  );
  return hit.text;
}

/** Open a page from the sidebar (English UI). */
export async function openPage(app, label) {
  const b = await app.session.button(label, 30_000);
  await b.click();
}

/** The visible text of the window. */
export function pageText(app) {
  return app.session.run("return document.body.innerText;");
}

/** The environment of a process, as a map. */
export function procEnv(pid) {
  const raw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
  const out = {};
  for (const kv of raw.split("\0")) {
    if (!kv) continue;
    const i = kv.indexOf("=");
    out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}

export function procExe(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return null;
  }
}

/** Running processes started from a build in the sandbox's browsers folder. */
export function browserPids(app, buildDir) {
  const dir = buildDir ?? path.join(app.data, "browsers");
  return processesUnder(app.work).filter((pid) => {
    const exe = procExe(pid);
    return exe !== null && (exe.startsWith(dir) || exe.replace(/ \(deleted\)$/, "").startsWith(dir));
  });
}

/** The engine's process id (as the app reports it). */
export async function enginePid(app) {
  const s = await app.invoke("engine_status");
  return s.pid ?? null;
}

/* ------------------------------------------------------------------ zip */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * A zip archive (stored, no compression). entries: [{ name, data, mode }]
 * where mode is the Unix mode (0o100755 for an executable file, 0o120777
 * for a symlink whose data is its target, 0o040755 for a folder).
 */
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? "", "utf8");
    const mode = e.mode ?? (e.name.endsWith("/") ? 0o040755 : 0o100644);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((mode & 0xffff) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A tiny "build" whose launcher is a shell script (enough to install, not to browse). */
export function fakeBuildZip(engine, marker = "fake") {
  const exe = engine === "camoucat" ? "camoucat-bin" : "camouwolf";
  return makeZip([
    { name: `${engine}/`, mode: 0o040755 },
    { name: `${engine}/${exe}`, data: `#!/bin/sh\necho ${marker}\nexit 3\n`, mode: 0o100755 },
    { name: `${engine}/README.txt`, data: `${marker}\n` },
  ]);
}

/** Files (relative) and sizes under a folder, symlinks not followed. */
export function listTree(dir) {
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else out.push(r);
    }
  };
  if (fs.existsSync(dir)) walk("");
  return out;
}

export const MB = 1024 * 1024;

/**
 * Click a button (by its text or aria-label) on the Browsers page: inside the
 * engine card titled `card`, and inside its build row `row` when given.
 * Returns false when there is no such enabled button.
 */
export function clickInCard(app, card, label, row = null) {
  return app.session.run(
    `const [card, label, row] = arguments;
     const h = [...document.querySelectorAll("h2")].find((x) => x.textContent.trim() === card);
     let box = h && h.closest(".overflow-hidden");
     if (box && row) box = [...box.querySelectorAll("li")].find((li) => li.querySelector("span.font-medium")?.textContent.trim() === row) ?? null;
     const b = box && [...box.querySelectorAll("button")].find((x) => x.innerText.trim() === label || x.getAttribute("aria-label") === label);
     if (!b || b.disabled) return false;
     b.click();
     return true;`,
    card,
    label,
    row,
  );
}

/** The text of an engine card on the Browsers page (null when absent). */
export function cardText(app, card) {
  return app.session.run(
    `const h = [...document.querySelectorAll("h2")].find((x) => x.textContent.trim() === arguments[0]);
     const box = h && h.closest(".overflow-hidden");
     return box ? box.innerText : null;`,
    card,
  );
}

/** Click a button (by text) in the open dialog. */
export function clickInDialog(app, label) {
  return app.session.run(
    `const d = [...document.querySelectorAll('[role="dialog"]')].at(-1);
     const b = d && [...d.querySelectorAll("button")].find((x) => x.innerText.trim() === arguments[0]);
     if (!b) return false;
     b.click();
     return true;`,
    label,
  );
}

/** The text of the open dialog (null when none). */
export function dialogText(app) {
  return app.session.run(`const d = [...document.querySelectorAll('[role="dialog"]')].at(-1); return d ? d.innerText : null;`);
}
