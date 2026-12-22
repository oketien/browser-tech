// Browser builds without big downloads (PLAN B, items 14 to 16): the release
// lists, how a download is checked (SHA-256, cut-off transfers, unsafe
// archives), cancel and the jobs list, file checks and repair, the update
// check (by hand, on a timer, automatic download) and what the window shows.
//
// The engine reaches GitHub through browsers-net.mjs (a local proxy): the
// release API answers from a recording and the archives a test needs are
// served from here, so nothing large is downloaded. The sandbox has the
// seed's Camoucat and Camouwolf.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { waitUntil } from "./harness.mjs";
import { assetPath, fakeNet, fakeRelease, RELEASE_API, serveBytes, sha256 } from "./browsers-net.mjs";
import { EventLog, fakeBuildZip, makeZip, MB, openPage, pageText, recordToasts, toasts, waitToast, startAppRetry } from "./browsers-util.mjs";

let net;
let app;
let ev;
let seed; // { camoucat: id, camouwolf: id } installed from the seed

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENGINES = ["camoucat", "camouwolf"];
const TITLE = { camoucat: "Camoucat", camouwolf: "Camouwolf" };

/** Version order for checking lists: dotted version, then build (alpha < beta < numbers). */
function compareIds(a, b) {
  const split = (id) => {
    const i = id.indexOf("-");
    return [id.slice(0, i), id.slice(i + 1)];
  };
  const [va, ba] = split(a);
  const [vb, bb] = split(b);
  const nums = (v) => v.split(".").map(Number);
  const na = nums(va);
  const nb = nums(vb);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (na[i] ?? 0) - (nb[i] ?? 0);
    if (d) return d;
  }
  const rank = (b) => {
    const [tag, n] = b.split(".");
    if (/^\d+$/.test(tag)) return [2, Number(tag)];
    return [tag === "alpha" ? 0 : 1, Number(n ?? 0)];
  };
  const [ra, xa] = rank(ba);
  const [rb, xb] = rank(bb);
  return ra - rb || xa - xb;
}

async function installedIds(engine) {
  return (await app.engine("browsers.installed", { engine })).map((b) => b.id);
}

/** Leftovers of installs: staging and replaced folders, temp downloads. */
function leftovers() {
  const out = [];
  for (const engine of ENGINES) {
    const dir = path.join(app.data, "browsers", engine);
    for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (n.startsWith(".staging-") || n.includes(".old-")) out.push(`${engine}/${n}`);
  }
  const tmp = path.join(app.data, "tmp");
  for (const n of fs.existsSync(tmp) ? fs.readdirSync(tmp) : []) if (n.startsWith("install-")) out.push(`tmp/${n}`);
  return out;
}

async function waitJob(jobId, timeoutMs = 120_000) {
  const e = await ev.waitFor(
    (p) => p?.type === "browser-job" && p.jobId === jobId && ["done", "error", "cancelled"].includes(p.phase),
    `install job ${jobId} to end`,
    timeoutMs,
  );
  return e.payload;
}

function phasesOf(jobId) {
  const seen = [];
  for (const p of ev.payloads((x) => x?.type === "browser-job" && x.jobId === jobId)) if (seen.at(-1) !== p.phase) seen.push(p.phase);
  return seen;
}

/** Offer a fake release (prepended to the real list) and serve its archive. */
function offer(engine, id, zip, { digest = true, sidecar = null, prerelease = false } = {}) {
  const rel = fakeRelease(engine, id, { size: zip.length, sha256: digest ? sha256(zip) : null, sidecar: sidecar !== null, prerelease });
  const prev = apiEdits.get(engine) ?? [];
  apiEdits.set(engine, [rel, ...prev.filter((r) => r.tag_name !== rel.tag_name)]);
  net.api(RELEASE_API[engine], (list) => [...apiEdits.get(engine), ...(list ?? [])]);
  const offs = [serveBytes(net, assetPath(engine, id), zip)];
  if (sidecar !== null) {
    const p = `${assetPath(engine, id)}.sha256`;
    offs.push(
      net.route(`sidecar:${id}`, "github.com", (u) => u.pathname === p, (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(sidecar);
        return { status: 200 };
      }),
    );
  }
  return () => offs.forEach((f) => f());
}
const apiEdits = new Map();
function withdrawOffers() {
  apiEdits.clear();
  net.clearApi();
  net.clearRoutes();
}

async function installAndWait(engine, id, extra = {}) {
  const job = await app.engine("browsers.install", { engine, id, ...extra });
  return { job, end: await waitJob(job.jobId) };
}

before(async () => {
  net = await fakeNet();
  app = await startAppRetry({ name: "browsers-releases", env: net.env, settings: { language: "en" } });
  ev = await new EventLog(app).start();
  await recordToasts(app);
  seed = {};
  for (const b of await app.engine("browsers.installed")) seed[b.engine] ??= b.id;
  assert.ok(seed.camoucat && seed.camouwolf, `the seed should hold both engines: ${JSON.stringify(seed)}`);
});

after(async () => {
  await app?.stop();
  await net?.close();
});

describe("release lists (item 14)", { timeout: 300_000 }, () => {
  it("knows both engines and this machine's OS and CPU", async () => {
    const info = await app.engine("engine.info");
    for (const id of ENGINES) {
      const e = info.engines.find((x) => x.id === id);
      assert.ok(e?.supported, `${id} should be supported on Linux x86_64: ${JSON.stringify(e)}`);
      assert.equal(e.os, "lin");
      assert.equal(e.arch, "x86_64");
    }
    assert.equal(info.engines.find((x) => x.id === "camoucat").repo, "daijro/camoucat");
    assert.equal(info.engines.find((x) => x.id === "camouwolf").repo, "CamouBrowser/camouwolf");
  });

  for (const engine of ENGINES) {
    it(`lists the ${engine} builds GitHub offers for Linux x86_64, with sizes and SHA-256, newest first`, async () => {
      const releases = await net.recorded(RELEASE_API[engine]);
      const assets = new Map();
      for (const r of releases) for (const a of r.assets ?? []) if (a.name.endsWith("-lin.x86_64.zip")) assets.set(a.browser_download_url, { a, r });
      const list = await app.engine("browsers.available", { engine, refresh: true });
      assert.equal(list.stale, false, "a fresh list");
      assert.ok(list.versions.length >= 1, "some builds");
      assert.equal(new Set(list.versions.map((v) => v.id)).size, list.versions.length, "each build once");
      for (const v of list.versions) {
        assert.match(v.url, /-lin\.x86_64\.zip$/, `${v.id}: only Linux x86_64 archives, no .sha256 sidecars`);
        const src = assets.get(v.url);
        assert.ok(src, `${v.id}: ${v.url} is not an asset of the releases`);
        assert.equal(v.size, src.a.size, `${v.id}: size`);
        assert.equal(v.sha256, src.a.digest?.replace(/^sha256:/, "") ?? null, `${v.id}: SHA-256 is GitHub's digest`);
        assert.equal(v.prerelease, src.r.prerelease || /alpha/.test(v.id), `${v.id}: prerelease flag`);
      }
      const stable = list.versions.filter((v) => !v.prerelease);
      const newest = [...stable].sort((a, b) => compareIds(b.id, a.id))[0];
      assert.equal(stable[0].id, newest.id, "the first stable build is the newest stable one");
      // Asked for the latest without naming one, the engine picks that build.
      await assert.rejects(
        app.engine("browsers.install", { engine }),
        (e) => e.message.includes(`${newest.id} is already installed`),
        `install without a version should pick ${newest.id} (installed from the seed)`,
      );
    });
  }
});

describe("a download is checked before it is installed (item 14)", { timeout: 300_000 }, () => {
  it("rejects an archive whose bytes do not match the release's SHA-256, and leaves nothing behind", async () => {
    const releases = await net.recorded(RELEASE_API.camoucat);
    const asset = releases.flatMap((r) => r.assets).find((a) => a.name === "camoucat-159.0-beta.47-lin.x86_64.zip");
    assert.ok(asset?.digest, "the recording has 159.0-beta.47 with a digest");
    const off = serveBytes(net, assetPath("camoucat", "159.0-beta.47"), crypto.randomBytes(3 * MB));
    try {
      const { job, end } = await installAndWait("camoucat", "159.0-beta.47");
      assert.equal(end.phase, "error", JSON.stringify(end));
      assert.equal(end.code, "checksum");
      assert.match(end.error, new RegExp(`checksum mismatch: expected ${asset.digest.slice(7, 19)}`));
      assert.deepEqual(phasesOf(job.jobId), ["download", "verify", "error"]);
      assert.ok(!(await installedIds("camoucat")).includes("159.0-beta.47"), "not installed");
      assert.ok(!fs.existsSync(path.join(app.data, "browsers", "camoucat", "159.0-beta.47")), "no folder");
      assert.deepEqual(leftovers(), [], "no staging folder or temp download left");
      await waitToast(app, /Installing Camoucat 159\.0-beta\.47 failed: checksum mismatch/, "the window to say the install failed");
    } finally {
      off();
    }
  });

  it("rejects a transfer that stops before its announced length", async () => {
    const off = serveBytes(net, assetPath("camoucat", "159.0-beta.47"), crypto.randomBytes(2 * MB), { contentLength: 6 * MB, cutAt: 2 * MB });
    try {
      const { end } = await installAndWait("camoucat", "159.0-beta.47");
      assert.equal(end.phase, "error", JSON.stringify(end));
      assert.match(end.error, /download (incomplete|interrupted)/, end.error);
      assert.deepEqual(leftovers(), []);
      assert.ok(!(await installedIds("camoucat")).includes("159.0-beta.47"));
    } finally {
      off();
    }
  });

  it("rejects a truncated transfer without a length (caught by the SHA-256)", async () => {
    const off = serveBytes(net, assetPath("camoucat", "159.0-beta.47"), crypto.randomBytes(2 * MB), { chunked: true });
    try {
      const { end } = await installAndWait("camoucat", "159.0-beta.47");
      assert.equal(end.phase, "error", JSON.stringify(end));
      assert.equal(end.code, "checksum", end.error);
      assert.deepEqual(leftovers(), []);
    } finally {
      off();
    }
  });

  it("uses the .sha256 file when the release has no digest, and refuses a wrong one", async () => {
    const good = fakeBuildZip("camoucat", "sidecar-ok");
    const off1 = offer("camoucat", "159.0-beta.97", good, { digest: false, sidecar: `${sha256(good)}  camoucat-159.0-beta.97-lin.x86_64.zip\n` });
    const bad = fakeBuildZip("camoucat", "sidecar-bad");
    const off2 = offer("camoucat", "159.0-beta.96", bad, { digest: false, sidecar: `${sha256(good)}  camoucat-159.0-beta.96-lin.x86_64.zip\n` });
    try {
      const list = await app.engine("browsers.available", { engine: "camoucat", refresh: true });
      assert.equal(list.versions.find((v) => v.id === "159.0-beta.97")?.sha256, null, "the release offers no digest");
      const ok = await installAndWait("camoucat", "159.0-beta.97");
      assert.equal(ok.end.phase, "done", JSON.stringify(ok.end));
      assert.deepEqual(phasesOf(ok.job.jobId), ["download", "verify", "extract", "done"]);
      const b = (await app.engine("browsers.installed", { engine: "camoucat" })).find((x) => x.id === "159.0-beta.97");
      assert.equal(b?.verified, true, "verified against the .sha256 file");
      assert.equal(b.sha256, sha256(good));
      assert.equal(b.healthy, true);
      const wrong = await installAndWait("camoucat", "159.0-beta.96");
      assert.equal(wrong.end.phase, "error");
      assert.equal(wrong.end.code, "checksum", wrong.end.error);
      assert.ok(!(await installedIds("camoucat")).includes("159.0-beta.96"));
    } finally {
      off1();
      off2();
    }
  });

  it("installs a build whose release publishes no SHA-256 at all only as 'unverified'", async () => {
    const zip = fakeBuildZip("camoucat", "nochecksum");
    const off = offer("camoucat", "159.0-beta.93", zip, { digest: false });
    try {
      const { end } = await installAndWait("camoucat", "159.0-beta.93");
      assert.equal(end.phase, "done", JSON.stringify(end));
      const b = (await app.engine("browsers.installed", { engine: "camoucat" })).find((x) => x.id === "159.0-beta.93");
      assert.equal(b?.verified, false, "marked unverified (the window shows the 'Unverified' badge)");
      await waitUntil(() => /159\.0-beta\.93: the release publishes no SHA-256; installed unverified/.test(app.logs(20000)), "the warning in the log", 10_000);
      await app.engine("browsers.remove", { engine: "camoucat", id: "159.0-beta.93" });
    } finally {
      off();
    }
  });

  it("refuses archives with paths or links that leave the install folder", async () => {
    const slip = makeZip([
      { name: "camoucat/camoucat-bin", data: "#!/bin/sh\n", mode: 0o100755 },
      { name: "../../../escaped-by-zip.txt", data: "outside" },
    ]);
    const link = makeZip([
      { name: "camoucat/camoucat-bin", data: "#!/bin/sh\n", mode: 0o100755 },
      { name: "camoucat/escape-link", data: "../../../../../../etc", mode: 0o120777 },
    ]);
    const off1 = offer("camoucat", "159.0-beta.95", slip);
    const off2 = offer("camoucat", "159.0-beta.94", link);
    try {
      const a = await installAndWait("camoucat", "159.0-beta.95");
      assert.equal(a.end.phase, "error", JSON.stringify(a.end));
      // The app's own check, or yauzl's file-name check before it.
      assert.match(a.end.error, /unsafe path in archive|invalid relative path/, a.end.error);
      for (const d of [path.join(app.data, "browsers"), app.data, app.work, path.dirname(app.work)]) {
        assert.ok(!fs.existsSync(path.join(d, "escaped-by-zip.txt")), `nothing written to ${d}`);
      }
      const b = await installAndWait("camoucat", "159.0-beta.94");
      assert.equal(b.end.phase, "error");
      assert.equal(b.end.code, "bad_archive", b.end.error);
      assert.match(b.end.error, /unsafe link in archive/);
      const ids = await installedIds("camoucat");
      assert.ok(!ids.includes("159.0-beta.95") && !ids.includes("159.0-beta.94"));
      assert.deepEqual(leftovers(), []);
    } finally {
      off1();
      off2();
    }
  });
});

describe("jobs, progress and cancel (item 14)", { timeout: 300_000 }, () => {
  it("shows a running download in the jobs list with progress, runs it once, and cancels it cleanly", async () => {
    const total = 64 * MB;
    let servedBytes = null;
    const off = net.route("slow", "github.com", (u) => u.pathname === assetPath("camoucat", "159.0-beta.46"), (_req, res) =>
      new Promise((resolve) => {
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": total });
        const chunk = crypto.randomBytes(256 * 1024);
        let sent = 0;
        const t = setInterval(() => {
          if (sent >= total) {
            clearInterval(t);
            res.end();
            return;
          }
          res.write(chunk);
          sent += chunk.length;
        }, 150);
        res.on("close", () => {
          clearInterval(t);
          servedBytes = sent;
          resolve({ status: 200, bytes: sent });
        });
      }),
    );
    try {
      const job = await app.engine("browsers.install", { engine: "camoucat", id: "159.0-beta.46" });
      assert.equal(job.alreadyRunning, false);
      await waitUntil(
        async () => (await app.engine("browsers.jobs")).some((j) => j.jobId === job.jobId && j.phase === "download"),
        "the job in browsers.jobs",
        20_000,
      );
      const again = await app.engine("browsers.install", { engine: "camoucat", id: "159.0-beta.46" });
      assert.deepEqual([again.jobId, again.alreadyRunning], [job.jobId, true], "asking twice joins the running job");
      await assert.rejects(app.engine("browsers.remove", { engine: "camoucat", id: "159.0-beta.46" }), /being installed/);
      await ev.waitFor((p) => p?.jobId === job.jobId && p.downloaded >= 4 * MB, "4 MB of progress", 30_000);
      const progress = ev.payloads((p) => p?.jobId === job.jobId && p.phase === "download" && p.downloaded > 0);
      assert.ok(progress.every((p) => p.total === total), "progress knows the total");
      assert.ok(progress.some((p) => p.speed > 0), "progress has a speed");
      for (let i = 1; i < progress.length; i++) assert.ok(progress[i].downloaded >= progress[i - 1].downloaded, "progress only grows");
      // The window shows it too.
      await openPage(app, "Browsers");
      await waitUntil(async () => /159\.0-beta\.46\s*\n?\s*Downloading/.test(await pageText(app)), "the job row on the Browsers page", 15_000);
      assert.deepEqual(await app.engine("browsers.cancel", { jobId: job.jobId }), { cancelled: true });
      const end = await waitJob(job.jobId, 30_000);
      assert.equal(end.phase, "cancelled", JSON.stringify(end));
      await waitUntil(async () => (await app.engine("browsers.jobs")).length === 0, "the jobs list to empty", 10_000);
      await waitUntil(() => servedBytes !== null, "the download to stop at the server", 10_000);
      assert.ok(servedBytes < total, "the transfer stopped");
      assert.deepEqual(leftovers(), []);
      assert.deepEqual(await app.engine("browsers.cancel", { jobId: job.jobId }), { cancelled: false }, "a finished job cannot be cancelled");
    } finally {
      off();
    }
  });
});

describe("checking and repairing an install (item 16)", { timeout: 300_000 }, () => {
  const dir = () => path.join(app.data, "browsers", "camoucat", "159.0-beta.97");

  it("finds missing and resized files", async () => {
    const before = await app.engine("browsers.verify", { engine: "camoucat", id: "159.0-beta.97" });
    assert.equal(before.ok, true, JSON.stringify(before));
    fs.rmSync(path.join(dir(), "README.txt"));
    fs.rmSync(path.join(dir(), "version.json"));
    fs.writeFileSync(path.join(dir(), "version.json"), "{}");
    const after = await app.engine("browsers.verify", { engine: "camoucat", id: "159.0-beta.97" });
    assert.equal(after.ok, false);
    assert.deepEqual(after.missing, ["README.txt"]);
    assert.deepEqual(after.changed, ["version.json"]);
  });

  it("repair downloads the build again and puts every file back", async () => {
    const zip = fakeBuildZip("camoucat", "sidecar-ok");
    const off = offer("camoucat", "159.0-beta.97", zip, { digest: true });
    try {
      await app.engine("browsers.available", { engine: "camoucat", refresh: true });
      const { job, end } = await installAndWait("camoucat", "159.0-beta.97", { replace: true });
      assert.equal(end.phase, "done", JSON.stringify(end));
      assert.ok(phasesOf(job.jobId).includes("extract"));
      const v = await app.engine("browsers.verify", { engine: "camoucat", id: "159.0-beta.97" });
      assert.equal(v.ok, true, JSON.stringify(v));
      assert.equal(fs.readFileSync(path.join(dir(), "README.txt"), "utf8"), "sidecar-ok\n");
      assert.deepEqual(leftovers(), [], "the replaced copy is gone");
      await assert.rejects(app.engine("browsers.install", { engine: "camoucat", id: "159.0-beta.97" }), /already installed/, "without replace it refuses");
    } finally {
      off();
    }
  });

  it("'Check files' notices a file whose content changed but not its size", async () => {
    const file = path.join(dir(), "README.txt");
    const size = fs.statSync(file).size;
    fs.rmSync(file); // a new file, not a write into a shared one
    fs.writeFileSync(file, "x".repeat(size));
    const v = await app.engine("browsers.verify", { engine: "camoucat", id: "159.0-beta.97" });
    assert.equal(
      v.ok,
      false,
      `README.txt was replaced by different bytes of the same size, yet verify reports ok (${v.checked} files "present and unchanged"): it compares sizes only`,
    );
  });

  it("removes a build, and says clearly when there is nothing to remove", async () => {
    assert.deepEqual(await app.engine("browsers.remove", { engine: "camoucat", id: "159.0-beta.97" }), { removed: true });
    assert.ok(!fs.existsSync(dir()));
    await assert.rejects(app.engine("browsers.remove", { engine: "camoucat", id: "159.0-beta.97" }), /Camoucat 159\.0-beta\.97 is not installed/);
    await assert.rejects(app.engine("browsers.remove", { engine: "camoucat", id: "../camouwolf" }), /bad version id/);
    await assert.rejects(app.engine("browsers.remove", { engine: "chrome", id: "1" }), /unknown engine/);
    await assert.rejects(app.engine("browsers.verify", { engine: "camoucat", id: "159.0-beta.97" }), /is not installed/);
  });
});

describe("update check (item 16)", { timeout: 400_000 }, () => {
  before(() => withdrawOffers());

  it("finds a newer Camoucat and a newer Camouwolf and tells the window", async () => {
    offer("camoucat", "159.0-beta.99", fakeBuildZip("camoucat", "update-99"));
    // Camouwolf tags restart their build at each Chromium version (alpha.1 ... then 1).
    offer("camouwolf", "159.0.8200.10-1", fakeBuildZip("camouwolf", "update-159"));
    const from = await ev.mark();
    const report = await app.invoke("browsers_check_updates");
    const cat = report.find((r) => r.engine === "camoucat");
    const wolf = report.find((r) => r.engine === "camouwolf");
    await ev.waitFor((_p, name) => name === "browsers://updates", "the browsers://updates event", 10_000, from);
    assert.equal(cat.updateAvailable, true, JSON.stringify(cat));
    assert.equal(cat.latest.id, "159.0-beta.99");
    assert.equal(cat.newestInstalled, seed.camoucat);
    assert.equal(wolf.latest?.id, "159.0.8200.10-1", "the newest Camouwolf release is the Chromium 159 one");
    assert.equal(
      wolf.updateAvailable,
      true,
      `Camouwolf 159.0.8200.10-1 is newer than the installed ${seed.camouwolf}, but the check says no update (${JSON.stringify(wolf)}): builds are compared by their build part only ("1" = "1")`,
    );
  });

  it("the Browsers page offers the newer Camoucat and installs it with 'Update'", async () => {
    await openPage(app, "Browsers");
    const line = `159.0-beta.99 is out (you have ${seed.camoucat}).`;
    await waitUntil(async () => (await pageText(app)).includes(line), `"${line}" on the page`, 15_000);
    const clicked = await app.session.run(
      `const s = [...document.querySelectorAll("span")].find((x) => x.innerText.includes(arguments[0]));
       const b = s && s.parentElement.querySelector("button");
       if (!b) return false;
       b.click();
       return true;`,
      line,
    );
    assert.ok(clicked, "the banner's Update button");
    await waitToast(app, /Camoucat 159\.0-beta\.99 installed\./, "the installed toast", 60_000);
    assert.ok((await installedIds("camoucat")).includes("159.0-beta.99"));
    await app.engine("browsers.remove", { engine: "camoucat", id: "159.0-beta.99" });
  });

  it("with 'Offer prereleases' on, the newest prerelease counts", async () => {
    withdrawOffers();
    const releases = await net.recorded(RELEASE_API.camoucat);
    const newestPre = (await app.engine("browsers.available", { engine: "camoucat", refresh: true })).versions[0];
    assert.ok(releases.length && newestPre, "a list");
    await app.invoke("update_settings", { patch: { includePrerelease: true } });
    try {
      const cat = (await app.invoke("browsers_check_updates")).find((r) => r.engine === "camoucat");
      assert.equal(cat.latest?.id, newestPre.id, JSON.stringify(cat));
      assert.equal(cat.updateAvailable, compareIds(newestPre.id, seed.camoucat) > 0);
      const off = (await app.invoke("update_settings", { patch: { includePrerelease: false } })).includePrerelease;
      assert.equal(off, false);
      const stable = (await app.invoke("browsers_check_updates")).find((r) => r.engine === "camoucat");
      assert.equal(stable.latest?.prerelease, false, "without the option only stable builds count");
    } finally {
      await app.invoke("update_settings", { patch: { includePrerelease: false } });
    }
  });

  // GitHub's limit is per address: every API call is refused, fallback repos too.
  const limited = () => ({
    status: 403,
    statusText: "rate limit exceeded",
    headers: { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "0" },
    body: { message: "API rate limit exceeded for 203.0.113.7. (But here's the good news: Authenticated requests get a higher rate limit.)", documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api" },
  });

  it("a check GitHub refuses is not answered from the list the engine fetched earlier", async () => {
    withdrawOffers();
    for (const engine of ENGINES) await app.engine("browsers.available", { engine, refresh: true });
    net.api("*", limited);
    try {
      const report = await app.invoke("browsers_check_updates");
      for (const r of report) {
        assert.ok(r.error, `GitHub refused the check (403 rate limit), yet ${r.engine}'s result carries no error: it answers from the list fetched before (${JSON.stringify(r)})`);
      }
    } finally {
      net.clearApi();
    }
  });

  it("a check GitHub refuses (rate limit) is reported as failed, not as 'all current'", async () => {
    net.api("*", limited);
    try {
      // A new engine has no list in memory to fall back on.
      await app.invoke("engine_restart");
      const report = await app.invoke("browsers_check_updates");
      for (const r of report) {
        assert.ok(r.error, `${r.engine}: the report carries the error: ${JSON.stringify(r)}`);
        assert.match(r.error, /403.*rate limit/i, "the error names the rate limit");
      }
      await openPage(app, "Browsers");
      const from = (await toasts(app)).length;
      await (await app.session.button("Check for new builds")).click();
      await waitUntil(async () => (await toasts(app)).length > from, "a toast after the check", 30_000);
      await sleep(1000);
      const said = (await toasts(app)).slice(from).map((t) => t.text);
      assert.ok(
        !said.some((t) => t.includes("Every browser is on its newest build.")),
        `the check failed for both engines (GitHub rate limit) but the window says: ${JSON.stringify(said)}`,
      );
    } finally {
      net.clearApi();
    }
  });

  it("when GitHub fails, the Camoucat list error is GitHub's answer, not a 404 from a repo that does not exist", async () => {
    net.api(RELEASE_API.camoucat, () => ({ status: 502, statusText: "Bad Gateway", body: { message: "Server Error" } }));
    try {
      await app.invoke("engine_restart"); // nothing in memory
      const saved = path.join(app.data, "cache", "available-camoucat.json");
      assert.ok(fs.existsSync(saved), `the engine keeps the last list at ${saved}`);
      fs.rmSync(saved); // nothing on disk: the first start, offline
      const err = await app.engine("browsers.available", { engine: "camoucat", refresh: true }).then(
        (r) => `no error: ${JSON.stringify(r).slice(0, 200)}`,
        (e) => e.message,
      );
      assert.match(err, /^engine_call: cannot list Camoucat releases: /, err);
      assert.match(err, /502|Bad Gateway|daijro\/camoucat/, `GitHub answered 502 for daijro/camoucat, but the error shown is: ${err}`);
    } finally {
      net.clearApi();
    }
  });
});

describe("updates on a timer (item 16)", { timeout: 600_000 }, () => {
  before(() => withdrawOffers());

  it("does not ask GitHub when 'Check for new browser builds' is off", async () => {
    await app.invoke("update_settings", { patch: { checkBrowserUpdates: false } });
    await app.restart();
    const from = net.requests.length;
    await sleep(35_000);
    const asked = net.seen("api.github.com", /\/releases/, from);
    assert.deepEqual(asked.map((r) => r.path), [], "no release lookups in the 35 s after start");
  });

  it("checks about 20 s after start when it is on, and the window shows the update", async () => {
    offer("camoucat", "159.0-beta.99", fakeBuildZip("camoucat", "update-99"));
    await app.invoke("update_settings", { patch: { checkBrowserUpdates: true, autoUpdateBrowsers: false } });
    const from = net.requests.length;
    const t0 = Date.now();
    await app.restart();
    ev = await new EventLog(app).start();
    await recordToasts(app);
    const got = await ev.waitFor((_p, name) => name === "browsers://updates", "the scheduled check's report", 120_000);
    const after = (Date.now() - t0) / 1000;
    assert.ok(net.seen("api.github.com", /daijro\/camoucat\/releases/, from).length > 0, "it asked GitHub");
    assert.ok(after < 75, `the report came ${after.toFixed(0)} s after the restart`);
    const cat = got.payload.find((r) => r.engine === "camoucat");
    assert.equal(cat?.updateAvailable, true, `the report: ${JSON.stringify(got.payload)}`);
    assert.equal(cat.latest.id, "159.0-beta.99");
    await waitToast(app, /New browser builds: camoucat 159\.0-beta\.99/, "the 'New browser builds' toast", 15_000);
    await openPage(app, "Browsers");
    const line = `159.0-beta.99 is out (you have ${seed.camoucat}).`;
    try {
      await waitUntil(async () => (await pageText(app)).includes(line), "the update banner", 30_000);
    } catch (e) {
      const card = (await app.session.run(`const h=[...document.querySelectorAll("h2")].find((x)=>x.textContent.trim()==="Camoucat"); return h ? h.closest(".overflow-hidden").innerText : null;`)) ?? "";
      assert.fail(`the report says ${cat.latest.id} is out, yet the Browsers page shows no "${line}" (Camoucat card: ${card.replaceAll("\n", " | ").slice(0, 400)})`);
    }
    assert.ok(!(await installedIds("camoucat")).includes("159.0-beta.99"), "nothing downloaded without 'Download new builds automatically'");
  });

  it("downloads the new build by itself, and does not remove a build a profile is set to use", async () => {
    // Last test of the file: it replaces the seed's Camoucat in this sandbox.
    const pinned = await app.createProfile({ name: "Pinned to the seed build", engine: "camoucat", browserVersion: seed.camoucat });
    assert.equal(pinned.browserVersion, seed.camoucat);
    await app.invoke("update_settings", { patch: { checkBrowserUpdates: true, autoUpdateBrowsers: true, removeOldBrowsers: true } });
    await app.restart();
    ev = await new EventLog(app).start();
    await waitUntil(async () => (await installedIds("camoucat")).includes("159.0-beta.99"), "the automatic download of 159.0-beta.99", 120_000, 1000);
    // Old builds are removed right after the download ends.
    await sleep(8000);
    const ids = await installedIds("camoucat");
    assert.ok(
      ids.includes(seed.camoucat),
      `"${pinned.name}" is set to use Camoucat ${seed.camoucat}, yet "Remove old builds after an update" deleted it (left: ${ids.join(", ")}); removing it by hand would have warned that profiles use it`,
    );
  });
});
