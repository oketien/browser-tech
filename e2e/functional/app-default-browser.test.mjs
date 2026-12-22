// PLAN A item 13: the app as the system's default browser. Registering
// writes the handler inside the sandbox's HOME only; a link the desktop
// hands to a second start of the app reaches the running one (single
// instance over D-Bus), which shows the window and asks which profile opens
// it; the chosen profile then opens the link.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Element } from "../app/webdriver.mjs";
import { waitUntil, webServer } from "./harness.mjs";
import { appEnv, secondStart, sleep, startAppPatient, vi, windowVisible } from "./app-helpers.mjs";

const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";
const DESKTOP = "camou-manager-links.desktop";
const realDesktop = path.join(os.homedir(), ".local", "share", "applications", DESKTOP);
const realMimeapps = path.join(os.homedir(), ".config", "mimeapps.list");

let app;
let web;
const profiles = {};
let realAtStart;

before(async () => {
  realAtStart = [statOf(realDesktop), statOf(realMimeapps)];
  web = await webServer();
  app = await startAppPatient({ name: "app-defaultbrowser" });
});

after(async () => {
  await app?.stop();
  await web?.close();
});

function statOf(p) {
  try {
    const s = fs.statSync(p);
    return { ino: s.ino, size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}
/** The desktop's environment inside the sandbox (no WebDriver variables). */
const desktopEnv = () => {
  const env = appEnv(app);
  for (const k of Object.keys(env)) if (/^(WEBKIT_|TAURI_WEBVIEW_AUTOMATION|TAURI_AUTOMATION)/.test(k)) delete env[k];
  return env;
};
const dialogLinks = () =>
  app.session.run(
    `const d = [...document.querySelectorAll("[role=dialog]")].find((x) => x.innerText.includes(arguments[0]));
     return d ? [...d.querySelectorAll("li")].map((li) => li.innerText.trim()) : null;`,
    vi.links.title,
  );
const openButton = () =>
  app.session.run(
    `const d = [...document.querySelectorAll("[role=dialog]")].find((x) => x.innerText.includes(arguments[0]));
     const b = d && [...d.querySelectorAll("button")].find((x) => x.innerText.trim() === arguments[1]);
     return b ? { disabled: b.disabled } : null;`,
    vi.links.title,
    vi.common.open,
  );
/** The dialog has finished its opening animation (a click during it hits the backdrop). */
async function dialogSettled() {
  await waitUntil(
    async () =>
      app.session.run(
        `const d = [...document.querySelectorAll("[role=dialog]")].find((x) => x.innerText.includes(arguments[0]));
         return !!d && document.getAnimations().every((a) => a.playState !== "running");`,
        vi.links.title,
      ),
    "the link dialog to settle",
    10_000,
  );
}
/** Pick a profile in the dialog's list by clicking its option, as a user does. */
async function pickOption(name) {
  await dialogSettled();
  const el = await app.session.run(
    `const d = [...document.querySelectorAll("[role=dialog]")].find((x) => x.innerText.includes(arguments[0]));
     return [...d.querySelectorAll("select option")].find((o) => o.textContent === arguments[1]) ?? null;`,
    vi.links.title,
    name,
  );
  assert.ok(el, `the option "${name}"`);
  await app.session.cmd("POST", `/element/${el[ELEMENT]}/click`, {});
}
/**
 * Choose another profile in the dialog's list: what the browser does when a
 * user picks it in the drop-down (the new value, then input and change).
 * (WebKitWebDriver refuses clicks on options below the first one.)
 */
async function chooseProfile(name) {
  await dialogSettled();
  const ok = await app.session.run(
    `const d = [...document.querySelectorAll("[role=dialog]")].find((x) => x.innerText.includes(arguments[0]));
     const s = d?.querySelector("select");
     const o = s && [...s.options].find((x) => x.textContent === arguments[1]);
     if (!o) return false;
     s.focus();
     s.value = o.value;
     s.dispatchEvent(new Event("input", { bubbles: true }));
     s.dispatchEvent(new Event("change", { bubbles: true }));
     return true;`,
    vi.links.title,
    name,
  );
  assert.ok(ok, `the option "${name}"`);
}
/** A mouse click at the element's centre through WebDriver actions (real input events). */
async function pointerClick(el) {
  await app.session.cmd("POST", "/actions", {
    actions: [
      {
        type: "pointer",
        id: "mouse",
        parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerMove", duration: 0, origin: { [ELEMENT]: el.id }, x: 0, y: 0 },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
        ],
      },
    ],
  });
  await app.session.cmd("DELETE", "/actions").catch(() => {});
}
async function dismissDialog() {
  if ((await dialogLinks()) === null) return;
  await (await app.session.button(vi.links.dismiss)).click();
  await waitUntil(async () => (await dialogLinks()) === null, "the link dialog to close", 10_000);
}
const opened = (p) => web.requests.some((r) => r.url === p);

describe("default browser (13)", { timeout: 900_000 }, () => {
  it("registers as the default browser with files inside the sandbox HOME only", async () => {
    const env = desktopEnv();
    const dataHome = env.XDG_DATA_HOME || path.join(env.HOME, ".local", "share");
    const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME, ".config");
    assert.ok(dataHome.startsWith(app.work) && configHome.startsWith(app.work), "the app's XDG folders are in the sandbox");
    const realBefore = [statOf(realDesktop), statOf(realMimeapps)];

    assert.equal((await app.invoke("default_browser_status")).registered, false);
    const st = await app.invoke("set_default_browser", { enabled: true });
    assert.deepEqual([st.registered, st.isDefault], [true, true], `status after registering: ${JSON.stringify(st)}`);
    const desktop = fs.readFileSync(path.join(dataHome, "applications", DESKTOP), "utf8");
    assert.ok(desktop.includes(`\nExec=${app.exe} %u\n`), `the handler starts this executable with the link:\n${desktop}`);
    assert.match(desktop, /MimeType=.*x-scheme-handler\/http;.*x-scheme-handler\/https;/);
    const mimeapps = fs.readFileSync(path.join(configHome, "mimeapps.list"), "utf8");
    assert.ok(mimeapps.includes(`x-scheme-handler/https=${DESKTOP}`), `mimeapps.list in the sandbox:\n${mimeapps}`);
    const query = execFileSync("xdg-mime", ["query", "default", "x-scheme-handler/https"], { env, encoding: "utf8" }).trim();
    assert.equal(query, DESKTOP, "the sandbox desktop now opens https links with the app");
    assert.deepEqual([statOf(realDesktop), statOf(realMimeapps)], realBefore, "the real ~/.local/share/applications and ~/.config/mimeapps.list are untouched");
  });

  it("a link opened by the desktop reaches the running app, which shows its window and asks for a profile", { timeout: 120_000 }, async () => {
    await app.invoke("hide_window");
    await waitUntil(async () => !(await windowVisible(app)), "the window to hide", 10_000);
    const url = `${web.url}/opened-by-desktop?x=1`;
    // As the desktop does: run the handler's desktop file with the link.
    const env = desktopEnv();
    const desktopFile = path.join(env.XDG_DATA_HOME || path.join(env.HOME, ".local", "share"), "applications", DESKTOP);
    const pidsBefore = app.appPids();
    const r = spawnSync("gio", ["launch", desktopFile, url], { env, encoding: "utf8", timeout: 30_000 });
    assert.equal(r.status, 0, `gio launch: ${r.stderr}`);
    await waitUntil(async () => JSON.stringify(await dialogLinks()) === JSON.stringify([url]), "the dialog with the link", 30_000);
    assert.equal(await windowVisible(app), true, "the window came up");
    await waitUntil(() => app.appPids().length === pidsBefore.length, "the second start to exit", 20_000);
    assert.deepEqual(app.appPids(), pidsBefore, "only the first instance runs");
    await dismissDialog();
  });

  it("with no profile yet, the link dialog says so in words for users", { timeout: 60_000 }, async () => {
    await secondStart(app, [`${web.url}/no-profile-yet`], 30_000);
    await waitUntil(async () => (await dialogLinks()) !== null, "the dialog", 30_000);
    const text = await app.session.run(
      `return [...document.querySelectorAll("[role=dialog]")].find((x) => x.innerText.includes(arguments[0]))?.innerText ?? "";`,
      vi.links.title,
    );
    await dismissDialog();
    // Then the profiles the next tests use; sorted by name in the dialog: "A …" first.
    profiles.a = await app.createProfile({ name: "A link profile" });
    profiles.b = await app.createProfile({ name: "B link profile" });
    assert.ok(!/kế hoạch|nhóm C|group C|the plan/i.test(text), `the dialog tells the user about the developers' plan: "${text.split("\n").find((l) => /kế hoạch|plan/i.test(l))}"`);
  });

  it("a second start with links hands them over and exits at once", { timeout: 120_000 }, async () => {
    const page = path.join(app.work, "local page.html");
    fs.writeFileSync(page, "<title>Local</title>");
    const links = [`${web.url}/second-1`, `${web.url}/second-2`];
    const r = await secondStart(app, ["--some-flag", ...links, page, "not-a-link"], 30_000);
    assert.equal(r.code, 0, `the second start exits with 0 (${r.signal ?? ""} ${r.out.slice(-500)})`);
    assert.ok(r.ms < 15_000, `it exits quickly (${r.ms} ms)`);
    await waitUntil(async () => (await dialogLinks())?.length === 3, "the dialog with the links", 30_000);
    const fileUrl = new URL(`file://${fs.realpathSync(page)}`).href;
    assert.deepEqual(await dialogLinks(), [...links, fileUrl], "http(s) links and the local page, nothing else");
    await dismissDialog();
  });

  it("Open can be clicked for the profile the list shows as chosen", { timeout: 120_000 }, async () => {
    // The list shows the first profile as chosen; picking the profile shown
    // must allow Open.
    await secondStart(app, [`${web.url}/only-one`], 30_000);
    await waitUntil(async () => (await dialogLinks()) !== null, "the dialog", 30_000);
    const shown = await app.session.run(
      `const s = document.querySelector("[role=dialog] select"); return s.options[s.selectedIndex]?.textContent ?? null;`,
    );
    assert.equal(shown, "A link profile", "the list shows the first profile");
    await pickOption("A link profile");
    await sleep(500);
    const b = await openButton();
    try {
      assert.equal(b?.disabled, false, `the list shows "${shown}" as chosen and the user picked it, but Open stays disabled`);
    } finally {
      await dismissDialog();
    }
  });

  it("opens the link in the profile picked in the dialog", { timeout: 300_000 }, async () => {
    await secondStart(app, [`${web.url}/opened-by-link`], 30_000);
    await waitUntil(async () => (await dialogLinks()) !== null, "the dialog", 30_000);
    await chooseProfile("B link profile");
    await waitUntil(async () => (await openButton())?.disabled === false, "Open to be enabled", 5_000);
    // The dialog's own Open button: each closed profile's row on the page
    // behind it has an "Open" button too, earlier in the document, and a
    // click there lands on the dialog's backdrop, which dismisses it.
    const ref = await app.session.run(
      `const d = [...document.querySelectorAll("[role=dialog]")].find((x) => x.innerText.includes(arguments[0]));
       return [...d.querySelectorAll("button")].find((x) => x.innerText.trim() === arguments[1]) ?? null;`,
      vi.links.title,
      vi.common.open,
    );
    assert.ok(ref, "the dialog's Open button");
    const open = new Element(app.session, ref[ELEMENT]);
    try {
      await open.click();
    } catch (e) {
      if (!/intercepted/.test(e.message)) throw e;
      // If WebKitWebDriver says so although nothing covers the button (the
      // element at its centre is the button itself), a real pointer click
      // through WebDriver actions goes through.
      const onTop = await app.session.run(
        `const b = [...document.querySelectorAll("[role=dialog] button")].find((x) => x.innerText.trim() === arguments[0]);
         const r = b.getBoundingClientRect();
         const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
         return !!t && b.contains(t);`,
        vi.common.open,
      );
      assert.ok(onTop, "the Open button is the element on top at its centre");
      await pointerClick(open);
    }
    await waitUntil(async () => (await dialogLinks()) === null, "the dialog to close after Open", 10_000);
    try {
      await waitUntil(() => opened("/opened-by-link"), "the profile to load the link", 120_000, 1000);
      // In the profile picked, not the one the list suggested first.
      assert.equal((await app.profile(profiles.b.id)).running, true, `"B link profile" runs`);
      assert.equal((await app.profile(profiles.a.id)).running, false, `"A link profile" stays closed`);
    } catch (e) {
      if (e instanceof assert.AssertionError) throw e;
      const p = await app.profile(profiles.b.id);
      assert.fail(
        `after picking "B link profile" and clicking Open the dialog closed, but the profile never opened the link (profile running: ${p.running}; the test server got: ${web.requests.map((x) => x.url).join(", ") || "nothing"})`,
      );
    } finally {
      for (const p of [profiles.a, profiles.b]) if ((await app.profile(p.id)).running) await app.stopProfile(p.id);
    }
  });

  it("opens links straight in the remembered profile when the app is told not to ask", { timeout: 300_000 }, async () => {
    await app.invoke("update_settings", { patch: { askProfileForLinks: false, defaultLinkProfile: profiles.a.id } });
    await secondStart(app, [`${web.url}/opened-directly`], 30_000);
    try {
      await waitUntil(() => opened("/opened-directly"), "the remembered profile to load the link", 120_000, 1000);
    } catch {
      const p = await app.profile(profiles.a.id);
      assert.fail(
        `with "always open links with this profile" set, the link was not opened (profile running: ${p.running}; the dialog ${(await dialogLinks()) ? "asked again" : "did not show"})`,
      );
    } finally {
      await dismissDialog().catch(() => {});
      await app.invoke("update_settings", { patch: { askProfileForLinks: true, defaultLinkProfile: null } });
      if ((await app.profile(profiles.a.id)).running) await app.stopProfile(profiles.a.id);
    }
  });

  it("unregisters: the handler file goes and the previous default comes back", async () => {
    const env = desktopEnv();
    const dataHome = env.XDG_DATA_HOME || path.join(env.HOME, ".local", "share");
    const st = await app.invoke("set_default_browser", { enabled: false });
    assert.deepEqual([st.registered, st.isDefault], [false, false]);
    assert.ok(!fs.existsSync(path.join(dataHome, "applications", DESKTOP)), "the handler file is gone");
    const query = spawnSync("xdg-mime", ["query", "default", "x-scheme-handler/https"], { env, encoding: "utf8" }).stdout.trim();
    assert.notEqual(query, DESKTOP, "https links no longer go to the app");
    assert.ok(!fs.existsSync(path.join(app.data, "previous-default-browser.txt")), "the note of the previous browser is removed");
    assert.deepEqual([statOf(realDesktop), statOf(realMimeapps)], realAtStart, "the real ~/.local/share/applications and ~/.config/mimeapps.list are untouched");
  });
});
