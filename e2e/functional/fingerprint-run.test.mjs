// Running browsers (PLAN E: 41, 43, 44, 45, 46, 49, 50; C 27 preview, 28
// history): launch time on both engines, opening a link in a running profile,
// its tab list, closing a tab, placing a window, a crash (kill -9 of the
// browser), force stop, opening many with a parallel limit, stop all, quitting
// the app with browsers open, the preview screenshot, the activity history,
// the traffic counters and human-like input.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { processesUnder, root, startApp, waitUntil, webServer } from "./harness.mjs";
import { browserPids, events, listen, mainBrowserPid, quitGracefully, startAppRetry, waitClosed } from "./fingerprint-helpers.mjs";

let app;
let web;
const ids = {};

const HUMAN_PAGE = `<!doctype html><html><head><title>human</title></head><body style="margin:0">
<button id="b" style="position:absolute;left:600px;top:400px;width:120px;height:40px">Press me</button><pre id="out">{}</pre><script>
const s = { moves: 0, clicks: 0, firstMoveAt: 0, clickAt: 0, points: [] };
addEventListener("mousemove", (e) => { s.moves++; if (!s.firstMoveAt) s.firstMoveAt = performance.now(); if (s.points.length < 400) s.points.push([e.clientX, e.clientY]); });
document.getElementById("b").addEventListener("click", (e) => { s.clicks++; s.clickAt = performance.now(); s.isTrusted = e.isTrusted; document.getElementById("out").textContent = JSON.stringify(s); });
</script></body></html>`;

async function run(id) {
  return (await app.profile(id)).run ?? null;
}

async function historyOf(id) {
  return app.invoke("profiles_history", { id, limit: 50 });
}

async function mcp(name, args) {
  const r = await app.api("POST", "/mcp", { jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } });
  if (r.error) throw new Error(`MCP ${name}: ${JSON.stringify(r.error)}`);
  return r.result;
}

before(async () => {
  web = await webServer({
    "/human": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(HUMAN_PAGE);
    },
  });
  app = await startAppRetry(startApp, { name: "fingerprint-run" });
  await listen(app, ["profiles://notice"]);
});

after(async () => {
  await app?.stop();
  await web?.close();
});

describe("fingerprint-run launch time", () => {
  for (const engine of ["camouwolf", "camoucat"]) {
    it(`${engine}: first and second launch times, and where the time goes`, { timeout: 400_000 }, async () => {
      const p = await app.createProfile({ engine, os: "linux" });
      ids[engine] = p.id;
      const times = [];
      for (let i = 0; i < 2; i++) {
        const t = Date.now();
        await app.api("POST", `/api/v1/profiles/${p.id}/start`, {});
        times.push(Date.now() - t);
        await app.stopProfile(p.id);
      }
      const logLines = app
        .logs(30000)
        .split("\n")
        .filter((l) => /engine|addons|sandbox|model|launch/i.test(l) && !/dbus|atk|portal/i.test(l))
        .slice(-12);
      console.log(`# ${engine} launches: ${times.join(" ms, ")} ms\n# ${logLines.join("\n# ")}`);
      assert.ok(times[0] < 120_000 && times[1] < 60_000, `launch times ${times}`);
    });
  }
});

describe("fingerprint-run open a link, tabs, close a tab (44, 45)", () => {
  for (const engine of ["camoucat", "camouwolf"]) {
    it(`${engine}: /open adds a tab, /tabs lists it, tabAction close removes it`, { timeout: 300_000 }, async () => {
      const id = ids[engine] ?? (await app.createProfile({ engine, os: "linux" })).id;
      await app.api("POST", `/api/v1/profiles/${id}/start`, {});
      try {
        const url = `${web.url}/opened-${engine}`;
        await app.api("POST", `/api/v1/profiles/${id}/open`, { url });
        let tabs = [];
        await waitUntil(async () => {
          tabs = await app.api("GET", `/api/v1/profiles/${id}/tabs`);
          tabs = Array.isArray(tabs) ? tabs : (tabs.tabs ?? []);
          return tabs.some((t) => t.url === url && t.title === "Test page");
        }, "the opened link in the tab list", 30_000);
        const before = tabs.length;
        const index = tabs.findIndex((t) => t.url === url);
        await app.invoke("profile_control", { id, action: "tabAction", params: { index, action: "close" } });
        await waitUntil(async () => {
          let t = await app.api("GET", `/api/v1/profiles/${id}/tabs`);
          t = Array.isArray(t) ? t : (t.tabs ?? []);
          tabs = t;
          return t.length === before - 1 && !t.some((x) => x.url === url);
        }, "the tab to close", 20_000);
      } finally {
        await app.stopProfile(id);
      }
    });
  }
});

describe("fingerprint-run window placement (46)", () => {
  it("camouwolf: setWindow moves and sizes the window; camoucat answers it cannot", { timeout: 300_000 }, async () => {
    const s = await app.launch(ids.camouwolf);
    try {
      await s.page.goto(`${web.url}/place`);
      await app.invoke("profile_control", { id: ids.camouwolf, action: "setWindow", params: { bounds: { x: 100, y: 50, width: 700, height: 500 } } });
      let got;
      await waitUntil(async () => {
        got = await s.page.evaluate(() => ({ x: window.screenX, y: window.screenY, w: window.outerWidth, h: window.outerHeight }));
        return got.w === 700 && got.h === 500;
      }, "the window's new size", 15_000).catch(() => {});
      assert.deepEqual({ w: got.w, h: got.h }, { w: 700, h: 500 }, `window after setWindow: ${JSON.stringify(got)}`);
      assert.ok(Math.abs(got.x - 100) <= 10 && Math.abs(got.y - 50) <= 40, `window position: ${JSON.stringify(got)}`);
    } finally {
      await s.browser.close().catch(() => {});
      await app.stopProfile(ids.camouwolf);
    }
    await app.api("POST", `/api/v1/profiles/${ids.camoucat}/start`, {});
    try {
      await assert.rejects(
        app.invoke("profile_control", { id: ids.camoucat, action: "setWindow", params: { bounds: { x: 0, y: 0, width: 700, height: 500 } } }),
        /cannot be placed/,
      );
    } finally {
      await app.stopProfile(ids.camoucat);
    }
  });
});

describe("fingerprint-run crash and force stop (43, 41)", () => {
  for (const engine of ["camoucat", "camouwolf"]) {
    it(`${engine}: kill -9 of the browser is seen as a crash (state, history, notice)`, { timeout: 300_000 }, async () => {
      const id = ids[engine];
      await app.api("POST", `/api/v1/profiles/${id}/start`, {});
      const pid = mainBrowserPid(app, id);
      assert.ok(pid, "the browser's main process");
      const t = Date.now();
      process.kill(pid, "SIGKILL");
      await waitClosed(app, id, 60_000);
      const seenIn = Date.now() - t;
      const h = await historyOf(id);
      assert.equal(h[0]?.kind, "crashed", `newest history entry after kill -9: ${JSON.stringify(h.slice(0, 2))}`);
      assert.ok(h[0].detail?.reason, `a reason: ${JSON.stringify(h[0])}`);
      await waitUntil(async () => (await events(app, "profiles://notice")).some((e) => e.payload?.id === id && e.payload.kind === "crashed"), "a crashed notice", 10_000);
      assert.equal(browserPids(app, id).length, 0, "no browser process left");
      console.log(`# ${engine}: crash seen in ${seenIn} ms, reason ${h[0].detail.reason}`);
      // It opens again after the crash.
      await app.api("POST", `/api/v1/profiles/${id}/start`, {});
      await app.stopProfile(id);
    });
  }

  it("camoucat: force stop (/kill) ends the browser and logs it", { timeout: 120_000 }, async () => {
    const id = ids.camoucat;
    await app.api("POST", `/api/v1/profiles/${id}/start`, {});
    await app.api("POST", `/api/v1/profiles/${id}/kill`, {});
    await waitClosed(app, id, 30_000);
    assert.equal(browserPids(app, id).length, 0, "no browser process left");
    const h = await historyOf(id);
    assert.ok(["closed", "crashed"].includes(h[0]?.kind), JSON.stringify(h.slice(0, 2)));
  });
});

describe("fingerprint-run open many with a limit, stop all (41)", () => {
  it("profiles_launch_many with parallel 1 opens one at a time; stop-all closes them all", { timeout: 400_000 }, async () => {
    const many = [];
    for (let i = 0; i < 3; i++) many.push((await app.createProfile({ engine: "camoucat", os: "linux" })).id);
    await app.session.run(
      `window.__lm = null;
       window.__TAURI_INTERNALS__.invoke("profiles_launch_many", { ids: arguments[0], parallel: 1 }).then((r) => (window.__lm = r), (e) => (window.__lm = { error: String(e) }));
       return true;`,
      many,
    );
    let maxStarting = 0;
    let states = [];
    await waitUntil(async () => {
      const list = await app.api("GET", "/api/v1/profiles");
      const mine = (Array.isArray(list) ? list : (list.items ?? [])).filter((p) => many.includes(p.id));
      states = mine.map((p) => p.run?.state ?? (p.running ? "running?" : "closed"));
      maxStarting = Math.max(maxStarting, states.filter((s) => s === "starting").length);
      return states.length === 3 && states.every((s) => s === "running");
    }, "the three profiles to run", 180_000, 100);
    const result = await app.session.run("return window.__lm;");
    assert.equal(maxStarting <= 1, true, `at most one opening at a time with parallel 1 (seen ${maxStarting})`);
    const started = (await Promise.all(many.map((id) => app.profile(id)))).map((p) => p.run?.startedAt).sort();
    console.log(`# launch_many parallel 1: max opening at once ${maxStarting}; startedAt ${started.join(", ")}; result ${JSON.stringify(result)?.slice(0, 200)}`);
    await app.api("POST", "/api/v1/stop-all", {});
    for (const id of many) await waitClosed(app, id, 60_000);
    for (const id of many) assert.equal(browserPids(app, id).length, 0, `no browser left for ${id}`);
  });
});

describe("fingerprint-run preview, history, traffic (27, 28, 50)", () => {
  it("camoucat: preview screenshot, history entries and traffic per domain", { timeout: 300_000 }, async () => {
    const id = ids.camoucat;
    const before = await app.profile(id);
    const s = await app.launch(id);
    try {
      for (let i = 0; i < 3; i++) await s.page.goto(`${web.url}/traffic-${i}`);
      const live = await app.invoke("profile_control", { id, action: "traffic", params: {} });
      assert.ok(live.requests >= 3, `live traffic: ${JSON.stringify(live)}`);
      assert.ok((live.hosts ?? []).some((h) => String(h.host ?? h.name).startsWith("127.0.0.1")), `hosts: ${JSON.stringify(live.hosts)}`);
      // The first preview comes 8 s after the start.
      await waitUntil(async () => Boolean((await app.profile(id)).screenshotAt), "a preview screenshot", 30_000);
      const shot = await app.invoke("profiles_screenshot", { id });
      assert.ok(shot && shot.length > 1000, `profiles_screenshot gives an image (${shot?.length})`);
    } finally {
      await s.browser.close().catch(() => {});
      await app.stopProfile(id);
    }
    const afterClose = await app.profile(id);
    assert.ok(afterClose.trafficRequests > (before.trafficRequests ?? 0), `traffic counters: ${before.trafficRequests} -> ${afterClose.trafficRequests}`);
    assert.ok(afterClose.trafficBytes > (before.trafficBytes ?? 0), `bytes: ${before.trafficBytes} -> ${afterClose.trafficBytes}`);
    assert.equal(afterClose.openCount, (before.openCount ?? 0) + 1, "open count");
    assert.ok(fs.existsSync(path.join(app.data, "profiles", id, "screenshot.jpg")), "screenshot.jpg kept");
    const h = await historyOf(id);
    assert.equal(h[0].kind, "closed", JSON.stringify(h.slice(0, 2)));
    assert.equal(h[1].kind, "opened", JSON.stringify(h.slice(0, 2)));
    assert.ok(typeof h[0].detail?.runSeconds === "number", JSON.stringify(h[0]));
  });
});

describe("fingerprint-run human-like input (49)", () => {
  it("camoucat with humanize: a click through the app's MCP tools, and through a Playwright script that applies camoucore's humanize, move the mouse like a person", { timeout: 300_000 }, async () => {
    const p = await app.createProfile({ engine: "camoucat", os: "linux", fingerprintOptions: { humanize: true } });
    const s = await app.launch(p.id);
    const out = {};
    try {
      // A script that connects through the API sends its own input: humanize
      // runs in the Playwright client that drives the page (camoucore wraps
      // that client's methods), so the app can only apply it to its own
      // automation, and the hint now says so (bug 18). A script gets it the
      // way camoucore documents for a connected browser: attach() after
      // connect, before it opens the page.
      const { attach } = await import(pathToFileURL(path.join(root, "engine", "node_modules", "camoucore", "dist", "camoucat", "src", "_humanize_playwright.js")).href);
      attach(s.browser, true, "linux");
      const own = await s.context.newPage();
      await own.goto(`${web.url}/human`);
      await own.click("#b");
      out.script = JSON.parse(await own.textContent("#out"));
      await own.close();
      // The app's own automation (MCP browser tools run in the engine).
      await mcp("browser_navigate", { profile: p.id, url: `${web.url}/human` });
      const snap = await mcp("browser_snapshot", { profile: p.id });
      const text = (snap.content ?? []).map((c) => c.text ?? "").join("\n");
      const ref = /button "Press me" \[ref=(\w+)\]/.exec(text)?.[1] ?? /Press me[^\n]*ref=(\w+)/.exec(text)?.[1];
      assert.ok(ref, `a ref for the button in the snapshot: ${text.slice(0, 500)}`);
      await mcp("browser_click", { profile: p.id, ref, element: "Press me button" });
      const pages = s.context.pages();
      const pg = pages.find((x) => x.url().endsWith("/human")) ?? pages.at(-1);
      out.mcp = JSON.parse(await pg.textContent("#out"));
    } finally {
      await s.browser.close().catch(() => {});
      await app.stopProfile(p.id);
    }
    const summary = { mcp: { moves: out.mcp?.moves, clicks: out.mcp?.clicks }, script: { moves: out.script?.moves, clicks: out.script?.clicks } };
    console.log(`# humanize: ${JSON.stringify(summary)}`);
    assert.equal(out.mcp.clicks, 1, "the MCP click landed");
    assert.ok(out.mcp.moves >= 5, `the engine's click moves the mouse along a path: ${JSON.stringify(summary)}`);
    assert.equal(out.script.clicks, 1, "the script's click landed");
    assert.ok(out.script.moves >= 5, `a script with camoucore's humanize attached moves the mouse along a path (mouse moves before the click: ${out.script.moves}): ${JSON.stringify(summary)}`);
  });
});

describe("fingerprint-run quitting the app closes the browsers", () => {
  it("quit with two profiles open: no browser left, and they are closed after the restart", { timeout: 300_000 }, async () => {
    for (const id of [ids.camoucat, ids.camouwolf]) await app.api("POST", `/api/v1/profiles/${id}/start`, {});
    assert.ok(browserPids(app, ids.camoucat).length && browserPids(app, ids.camouwolf).length, "both open");
    const q = await quitGracefully(app);
    console.log(`# quit: the app ended by itself ${q.ended} in ${q.ms} ms`);
    assert.ok(q.ended, "the app ends by itself after Quit");
    const browsersDir = path.join(app.data, "browsers");
    const t = Date.now();
    await waitUntil(() => processesUnder(browsersDir).length === 0, "the browsers to end", 20_000).catch(() => {});
    const left = processesUnder(browsersDir).map((pid) => {
      try {
        return `${pid} ${fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").slice(0, 160)}`;
      } catch {
        return `${pid} (gone)`;
      }
    });
    console.log(`# after quit: browsers gone ${left.length ? "NOT within 20 s" : `in ${Date.now() - t} ms`}`);
    assert.deepEqual(left, [], "no browser process within 20 s after the app quit");
    await app.open();
    await listen(app, ["profiles://notice"]);
    for (const id of [ids.camoucat, ids.camouwolf]) {
      const p = await app.profile(id);
      assert.equal(p.running, false, `${id} is not running after the restart`);
      const h = await historyOf(id);
      assert.equal(h[0].kind, "closed", `${id}: ${JSON.stringify(h.slice(0, 2))}`);
    }
  });
});
