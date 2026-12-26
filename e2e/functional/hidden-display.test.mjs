// M3: a hidden Camouwolf runs headed on an Xvfb display of its own (Linux),
// not in Chromium's headless mode, unless Settings turns that off.
// - the browser has no --headless switch and draws on X11, on a display the
//   app started for it (Chromium overwrites its environment block, so DISPLAY
//   cannot be read from /proc); the page sees a normal browser
// - the display ends with the browser
// - with the setting off, the same launch is Chromium's headless mode

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startApp, waitUntil } from "./harness.mjs";
import { mainBrowserPid, startAppRetry } from "./fingerprint-helpers.mjs";

let app;

before(async () => {
  app = await startAppRetry(startApp, { name: "hidden-display" });
});

after(async () => {
  await app?.stop();
});

const ppid = (pid) => {
  try {
    return Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[1]);
  } catch {
    return 0;
  }
};

/** Xvfb servers started by this app: an app process among their ancestors. */
function appXvfbs() {
  const mine = new Set(app.appPids());
  const out = [];
  for (const d of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    const pid = Number(d);
    let exe = "";
    try {
      exe = fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      continue;
    }
    if (!/\/Xvfb$/.test(exe)) continue;
    for (let p = ppid(pid), n = 0; p > 1 && n < 10; p = ppid(p), n++) {
      if (mine.has(p)) {
        out.push(pid);
        break;
      }
    }
  }
  return out;
}

const argvOf = (pid) => {
  try {
    // Chromium rewrites its title into one space-joined string.
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split(/[\0 ]/).filter(Boolean);
  } catch {
    return [];
  }
};

/** Opens the profile hidden, reads what the checks need, closes it. */
async function hiddenRun(id) {
  const s = await app.launch(id, { headless: true });
  const out = {};
  try {
    const pid = mainBrowserPid(app, id);
    out.argv = argvOf(pid);
    out.xvfbs = appXvfbs();
    await s.page.goto("about:blank");
    out.page = await s.page.evaluate(() => ({ ua: navigator.userAgent, webdriver: navigator.webdriver, outer: [window.outerWidth, window.outerHeight] }));
  } finally {
    await s.browser.close().catch(() => {});
    await app.stopProfile(id);
  }
  out.xvfbsAfter = await waitUntil(() => appXvfbs().length === 0, "the display to end", 15_000).then(
    () => [],
    () => appXvfbs(),
  );
  return out;
}

describe("hidden camouwolf", { skip: process.platform !== "linux" && "Linux only" }, () => {
  const c = {};
  it("opens a profile hidden with the setting on (the default), then off", { timeout: 300_000 }, async () => {
    const p = await app.createProfile({ engine: "camouwolf", os: "linux" });
    assert.equal((await app.invoke("get_settings")).hiddenVirtualDisplay, true, "on by default");
    c.on = await hiddenRun(p.id);
    await app.invoke("update_settings", { patch: { hiddenVirtualDisplay: false } });
    try {
      c.off = await hiddenRun(p.id);
    } finally {
      await app.invoke("update_settings", { patch: { hiddenVirtualDisplay: true } });
    }
  });

  it("draws headed on an X display the app started for it", () => {
    assert.ok(c.on, "opened");
    assert.ok(!c.on.argv.some((a) => a.startsWith("--headless")), c.on.argv.join(" "));
    assert.ok(c.on.argv.includes("--ozone-platform=x11"), c.on.argv.join(" "));
    assert.equal(c.on.xvfbs.length, 1, "one Xvfb of the app's own");
  });

  it("the page sees a browser with a window", () => {
    assert.doesNotMatch(c.on.page.ua, /Headless/i);
    assert.equal(c.on.page.webdriver, false);
    assert.ok(c.on.page.outer[0] > 0 && c.on.page.outer[1] > 0, JSON.stringify(c.on.page.outer));
  });

  it("the display ends with the browser", () => {
    assert.deepEqual(c.on.xvfbsAfter, []);
  });

  it("with the setting off, the launch is Chromium's headless mode, with no display of its own", () => {
    assert.ok(c.off, "opened");
    assert.ok(c.off.argv.some((a) => a.startsWith("--headless")), c.off.argv.join(" "));
    assert.equal(c.off.xvfbs.length, 0);
  });
});
