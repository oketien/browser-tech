// Network tools beside the browsers (Xray-core, wireproxy-awg): status, the
// update check, install from GitHub checked against the published SHA-256,
// remove, and the "Network tools" card on the Browsers page.
//
// The engine reaches GitHub through browsers-net.mjs: the release API answers
// from a recording, broken archives come from here, the real archives from
// GitHub (kept between runs when BROWSERS_ASSET_CACHE is set). The sandbox
// starts with the seed's Xray v26.11.9 and wireproxy v1.0.18.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { waitUntil } from "./harness.mjs";
import { fakeNet, serveBytes } from "./browsers-net.mjs";
import { EventLog, MB, openPage, pageText, recordToasts, toasts, waitToast, startAppRetry } from "./browsers-util.mjs";

const XRAY_API = "/repos/XTLS/Xray-core/releases/latest";
const WP_API = "/repos/artem-russkikh/wireproxy-awg/releases/latest";

let net;
let app;
let ev;
let tags; // latest tags in the recordings

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toolDir = (id) => path.join(app.data, "tools", id);
const status = async (check = false) => Object.fromEntries((await app.engine("tools.status", { check })).map((t) => [t.id, t]));
const run = (bin, args) => execFileSync(bin, args, { encoding: "utf8", timeout: 20_000 });
const assetUrl = (id, tag) =>
  id === "xray" ? `/XTLS/Xray-core/releases/download/${tag}/Xray-linux-64.zip` : `/artem-russkikh/wireproxy-awg/releases/download/${tag}/wireproxy_linux_amd64.tar.gz`;

/** A new engine process (it forgets the latest tags it saw), answering again. */
async function restartEngine() {
  await app.invoke("engine_restart");
  await waitUntil(
    () => app.engine("tools.status").then(
      () => true,
      () => false,
    ),
    "the engine to answer again",
    120_000,
    1000,
  );
}

/** Take the events so far and return where the next ones start. */
async function mark() {
  await ev.poll();
  return ev.all.length;
}

function leftovers() {
  const out = [];
  for (const n of fs.readdirSync(path.join(app.data, "tools"))) if (n.endsWith(".staging")) out.push(`tools/${n}`);
  const tmp = path.join(app.data, "tmp");
  for (const n of fs.existsSync(tmp) ? fs.readdirSync(tmp) : []) if (n.startsWith("tool-")) out.push(`tmp/${n}`);
  return out;
}

function toolPhases(tool, from) {
  const seen = [];
  for (const p of ev.payloads((x) => x?.type === "tool-progress" && x.tool === tool, from)) if (seen.at(-1) !== p.phase) seen.push(p.phase);
  return seen;
}

/** The text of one tool's row on the Browsers page. */
const rowText = (title) =>
  app.session.run(
    `const rows = [...document.querySelectorAll("div.divide-y > div")];
     const r = rows.find((x) => x.querySelector("div.font-medium")?.firstChild?.textContent === arguments[0]);
     return r ? r.innerText : null;`,
    title,
  );

/** Click a button (by its text or label) in one tool's row. */
const clickInRow = (title, label) =>
  app.session.run(
    `const rows = [...document.querySelectorAll("div.divide-y > div")];
     const r = rows.find((x) => x.querySelector("div.font-medium")?.firstChild?.textContent === arguments[0]);
     const b = r && [...r.querySelectorAll("button")].find((x) => x.innerText.trim() === arguments[1] || x.getAttribute("aria-label") === arguments[1]);
     if (!b) return false;
     b.click();
     return true;`,
    title,
    label,
  );

before(async () => {
  net = await fakeNet();
  app = await startAppRetry({ name: "browsers-tools", env: net.env, settings: { language: "en" } });
  ev = await new EventLog(app).start();
  await recordToasts(app);
  tags = { xray: (await net.recorded(XRAY_API)).tag_name, wireproxy: (await net.recorded(WP_API)).tag_name };
});

after(async () => {
  await app?.stop();
  await net?.close();
});

describe("status and update check", { timeout: 300_000 }, () => {
  it("shows the installed versions without asking GitHub", async () => {
    const from = net.requests.length;
    const s = await status();
    assert.deepEqual(
      [s.xray.installed, s.xray.supported, s.xray.busy, s.xray.latest],
      ["v26.11.9", true, false, null],
      JSON.stringify(s.xray),
    );
    assert.deepEqual([s.wireproxy.installed, s.wireproxy.supported, s.wireproxy.latest], ["v1.0.18", true, null]);
    assert.equal(net.seen("api.github.com", /./, from).length, 0, "no GitHub call");
    await assert.rejects(app.engine("tools.install", { tool: "openvpn" }), /unknown tool: openvpn/);
  });

  it("'Check for updates' finds the latest releases and says which tools are up to date", async () => {
    const s = await status(true);
    assert.equal(s.xray.latest, tags.xray);
    assert.equal(s.wireproxy.latest, tags.wireproxy);
    await openPage(app, "Browsers");
    await waitUntil(async () => (await rowText("Xray-core")) !== null, "the Xray-core row", 15_000);
    assert.ok(
      await app.session.run(`const b = [...document.querySelectorAll("button")].find((x) => x.innerText.trim() === "Check for updates"); if (!b) return false; b.click(); return true;`),
      "the card's 'Check for updates' button",
    );
    // The seed holds fixed versions; a release published since must show as
    // "<version> is out", the rest as "Up to date".
    const expect = (installed, latest) => (installed === latest ? /Up to date/ : new RegExp(`${latest.replace(/\./g, "\\.")} is out`));
    const want = { "Xray-core": expect("v26.11.9", tags.xray), "wireproxy-awg": expect("v1.0.18", tags.wireproxy) };
    await waitUntil(
      async () => want["Xray-core"].test((await rowText("Xray-core")) ?? "") && want["wireproxy-awg"].test((await rowText("wireproxy-awg")) ?? ""),
      `${want["Xray-core"]} and ${want["wireproxy-awg"]} on the rows`,
      20_000,
    );
    assert.match(await rowText("Xray-core"), /v26\.11\.9, installed/);
  });
});

describe("a download is checked before it replaces the installed tool", { timeout: 300_000 }, () => {
  it("refuses a corrupted Xray archive and keeps the working one", async () => {
    const off = serveBytes(net, assetUrl("xray", tags.xray), crypto.randomBytes(2 * MB));
    const from = await mark();
    try {
      await assert.rejects(app.engine("tools.install", { tool: "xray" }), /checksum mismatch for Xray-linux-64\.zip/);
      await ev.waitFor((p) => p?.type === "tool-progress" && p.tool === "xray" && p.phase === "error", "the error event", 10_000, from);
      assert.deepEqual(toolPhases("xray", from), ["download", "verify", "error"]);
      assert.equal((await status()).xray.installed, "v26.11.9", "still installed");
      assert.match(run(path.join(toolDir("xray"), "xray"), ["version"]), /^Xray 26\.11\.9/);
      assert.deepEqual(leftovers(), []);
      await waitToast(app, /checksum mismatch for Xray-linux-64\.zip/, "the error toast");
    } finally {
      off();
    }
  });

  it("refuses an archive whose release publishes no SHA-256", async () => {
    const dgst = `${assetUrl("xray", tags.xray)}.dgst`;
    const off = net.route("no dgst", "github.com", (u) => u.pathname === dgst, (_req, res) => {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return { status: 404 };
    });
    const off2 = serveBytes(net, assetUrl("xray", tags.xray), crypto.randomBytes(MB));
    try {
      await assert.rejects(app.engine("tools.install", { tool: "xray" }), new RegExp(`Xray-core ${tags.xray}: the release publishes no SHA-256 for Xray-linux-64\\.zip`));
      assert.equal((await status()).xray.installed, "v26.11.9");
      assert.deepEqual(leftovers(), []);
    } finally {
      off();
      off2();
    }
  });

  it("refuses a corrupted wireproxy archive (checksums.txt) and keeps the working one", async () => {
    const off = serveBytes(net, assetUrl("wireproxy", tags.wireproxy), crypto.randomBytes(MB));
    try {
      await assert.rejects(app.engine("tools.install", { tool: "wireproxy" }), /checksum mismatch for wireproxy_linux_amd64\.tar\.gz/);
      assert.equal((await status()).wireproxy.installed, "v1.0.18");
      assert.match(run(path.join(toolDir("wireproxy"), "wireproxy"), ["--version"]), /wireproxy, version 1\.0\.18/);
      assert.deepEqual(leftovers(), []);
    } finally {
      off();
    }
  });
});

describe("remove and install for real", { timeout: 600_000 }, () => {
  it("removes Xray from the card", async () => {
    await openPage(app, "Settings");
    await openPage(app, "Browsers");
    await waitUntil(async () => /v26\.11\.9, installed/.test((await rowText("Xray-core")) ?? ""), "the Xray-core row", 15_000);
    assert.ok(await clickInRow("Xray-core", "Remove"), "the row's Remove button");
    await waitUntil(async () => /Not installed: downloaded when a profile first needs it\./.test((await rowText("Xray-core")) ?? ""), "'Not installed' in the Xray-core row", 15_000);
    assert.equal(fs.existsSync(toolDir("xray")), false);
    assert.equal((await status()).xray.installed, null);
    assert.deepEqual(await app.engine("tools.remove", { tool: "xray" }), { removed: true }, "removing it again is harmless");
  });

  it("installs Xray from GitHub with progress, checked against its .dgst, and the binary runs", async () => {
    const from = await mark();
    const t0 = Date.now();
    const r = await app.engine("tools.install", { tool: "xray" });
    const secs = (Date.now() - t0) / 1000;
    assert.deepEqual(r, { tool: "xray", version: tags.xray });
    await ev.waitFor((p) => p?.type === "tool-progress" && p.tool === "xray" && p.phase === "done", "the done event", 10_000, from);
    assert.deepEqual(toolPhases("xray", from), ["download", "verify", "extract", "done"]);
    const total = ev.payloads((p) => p?.type === "tool-progress" && p.tool === "xray" && p.phase === "download" && p.total, from).at(-1)?.total;
    const manifest = JSON.parse(fs.readFileSync(path.join(toolDir("xray"), "tool.json"), "utf8"));
    const dgst = await (await fetch("https://github.com/XTLS/Xray-core/releases/download/" + tags.xray + "/Xray-linux-64.zip.dgst").catch(() => null))?.text?.();
    if (dgst) assert.equal(manifest.sha256, /SHA2-256=\s*([0-9a-f]{64})/.exec(dgst)?.[1], "the SHA-256 the release publishes");
    assert.match(run(path.join(toolDir("xray"), "xray"), ["version"]), new RegExp(`^Xray ${tags.xray.slice(1).replaceAll(".", "\\.")}`));
    assert.equal(fs.statSync(path.join(toolDir("xray"), "xray")).mode & 0o111, 0o111, "executable");
    assert.deepEqual(leftovers(), []);
    console.log(`Xray ${tags.xray}: ${(total / MB).toFixed(1)} MB archive, installed in ${secs.toFixed(1)} s`);
  });

  it("two installs of wireproxy at once share one download, from the card's button", async () => {
    assert.ok(await clickInRow("wireproxy-awg", "Remove"), "the row's Remove button");
    await waitUntil(async () => /Not installed/.test((await rowText("wireproxy-awg")) ?? ""), "'Not installed' in the wireproxy-awg row", 15_000);
    const from = net.requests.length;
    const fromEv = await mark();
    const t0 = Date.now();
    assert.ok(await clickInRow("wireproxy-awg", "Install"), "the Install button");
    const second = app.engine("tools.install", { tool: "wireproxy" });
    await waitUntil(async () => (await status()).wireproxy.busy || (await status()).wireproxy.installed, "the install to start", 10_000, 100);
    assert.deepEqual(await second, { tool: "wireproxy", version: tags.wireproxy });
    const secs = (Date.now() - t0) / 1000;
    await ev.waitFor((p) => p?.type === "tool-progress" && p.tool === "wireproxy" && p.phase === "done", "the done event", 10_000, fromEv);
    const downloads = net.seen("github.com", /wireproxy_linux_amd64\.tar\.gz$/, from);
    assert.equal(downloads.length, 1, `one download: ${JSON.stringify(downloads)}`);
    assert.deepEqual(toolPhases("wireproxy", fromEv), ["download", "verify", "extract", "done"]);
    assert.match(run(path.join(toolDir("wireproxy"), "wireproxy"), ["--version"]), new RegExp(`version ${tags.wireproxy.slice(1).replaceAll(".", "\\.")}`));
    await waitUntil(async () => new RegExp(`^${tags.wireproxy.replaceAll(".", "\\.")}, installed`, "m").test((await rowText("wireproxy-awg")) ?? ""), "the row to show the version", 15_000);
    const total = ev.payloads((p) => p?.type === "tool-progress" && p.tool === "wireproxy" && p.total, fromEv).at(-1)?.total;
    console.log(`wireproxy-awg ${tags.wireproxy}: ${(total / MB).toFixed(1)} MB archive, installed in ${secs.toFixed(1)} s`);
  });

  it("a newer release shows as an update on the card", async () => {
    net.api(XRAY_API, (rec) => ({ ...rec, tag_name: "v26.12.1", name: "Xray-core v26.12.1" }));
    try {
      // The engine remembers the latest tag for 30 minutes: a new engine asks again.
      await restartEngine();
      await openPage(app, "Settings");
      await openPage(app, "Browsers");
      await waitUntil(async () => (await rowText("Xray-core")) !== null, "the Xray-core row", 15_000);
      assert.ok(await app.session.run(`const b = [...document.querySelectorAll("button")].find((x) => x.innerText.trim() === "Check for updates"); if (!b) return false; b.click(); return true;`), "the card's 'Check for updates' button");
      await waitUntil(async () => /v26\.12\.1 is out/.test((await rowText("Xray-core")) ?? ""), "'v26.12.1 is out' on the Xray-core row", 20_000);
      assert.match(await rowText("Xray-core"), /Update/);
      assert.match((await rowText("wireproxy-awg")) ?? "", /Up to date/);
    } finally {
      net.clearApi();
    }
  });

  it("a failed update check says so on the card", async () => {
    net.api("*", () => ({ status: 403, statusText: "rate limit exceeded", headers: { "x-ratelimit-remaining": "0" }, body: { message: "API rate limit exceeded" } }));
    try {
      await restartEngine();
      await openPage(app, "Settings");
      await openPage(app, "Browsers");
      await waitUntil(async () => (await rowText("Xray-core")) !== null, "the Xray-core row", 15_000);
      const fromToasts = (await toasts(app)).length;
      await app.session.run(`[...document.querySelectorAll("button")].find((x) => x.innerText.trim() === "Check for updates").click();`);
      await sleep(5000);
      const row = await rowText("Xray-core");
      const said = (await toasts(app)).slice(fromToasts).map((t) => t.text);
      assert.ok(
        said.length > 0 || /could not|failed|error/i.test(row),
        `GitHub refused the check (403 rate limit) but the card shows no sign of it: row "${row.replaceAll("\n", " | ")}", toasts ${JSON.stringify(said)}`,
      );
    } finally {
      net.clearApi();
    }
  });
});
