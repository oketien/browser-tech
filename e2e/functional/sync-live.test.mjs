// Watching and driving running profiles (PLAN 48), doing in many profiles
// what is done in one (47), and sharing a running session with someone else
// (88) through a real Camou Sync server: the app's own viewer, another
// account's app, and the server's web viewer page in a separate headless
// Chromium.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core"; // the repository's own Playwright, for the web viewer
import { webServer } from "./harness.mjs";
import { captureEvents, events, invokeError, sleep, startSyncServer, startAppRetry, waitUntil } from "./sync-helpers.mjs";

const ALICE = { email: "alice@live.test", name: "Alice", password: "Alice live password 1" };
const BOB = { email: "bob@live.test", name: "Bob", password: "Bob live password 22" };
const EV = "engine://event";

let srv;
let web;
let A;
let B;
let viewerBrowser;
const S = { h: {} };

const PAGES = {
  "/paint": (req, res) => {
    const c = (new URL(req.url, "http://x").searchParams.get("c") ?? "ffffff").replace(/[^0-9a-f]/gi, "").slice(0, 6);
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><title>paint ${c}</title><style>html,body{margin:0;height:100%;background:#${c}}</style><body></body>`);
  },
  "/live": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><title>Live page</title>
<style>html,body{margin:0;height:5000px;background:#fff}#t{position:fixed;top:0;left:0;width:100%;height:30vh;font-size:40px;box-sizing:border-box}
#pad{position:fixed;top:50vh;left:0;width:100%;height:50vh;background:rgb(255,255,255)}</style>
<input id="t" aria-label="Typing box"><div id="pad"></div>
<script>let clicks=0;document.body.dataset.clicks="0";document.body.dataset.keys="";
document.getElementById("pad").addEventListener("click",()=>{clicks++;document.body.dataset.clicks=String(clicks);document.getElementById("pad").style.background=clicks%2?"rgb(220,20,60)":"rgb(255,255,255)";});
addEventListener("keydown",(e)=>{document.body.dataset.keys+=e.key+" ";});</script>`);
  },
  "/form": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><title>Form page</title>
<style>body{margin:0;height:4000px;font-size:20px;padding:10px}button#big{width:300px;height:100px}</style>
<p><label for="name">Name</label> <input id="name"></p>
<p><label><input type="checkbox" id="agree"> I agree</label></p>
<p><label for="color">Colour</label> <select id="color"><option value="red">Red</option><option value="green">Green</option><option value="blue">Blue</option></select></p>
<p><button id="big">Press me</button></p>
<p><a id="next" href="/second">Go to the second page</a></p>
<script>let pressed=0;const big=document.getElementById("big");big.dataset.pressed="0";big.addEventListener("click",()=>{pressed++;big.dataset.pressed=String(pressed);});</script>`);
  },
  "/second": (req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><title>Second page</title><h1>Second</h1>`);
  },
};

// Camoucat runs Playwright's page.evaluate in a world of its own (the page's
// globals are not visible there): the test pages keep their state in the DOM.
const clicksOf = (page) => page.evaluate(() => Number(document.body.dataset.clicks));
const keysOf = (page) => page.evaluate(() => document.body.dataset.keys ?? "");
const dump = (label, v) => `${label}: ${JSON.stringify(v).slice(0, 1500)}`;
const near = (c, want, tol = 45) => Array.isArray(c) && c.every((x, i) => Math.abs(x - want[i]) <= tol);

async function eventually(what, check, ms = 30_000, show = async () => "") {
  try {
    await waitUntil(check, what, ms, 300);
  } catch (e) {
    throw new Error(`${e.message}\nlast seen: ${await show().catch((x) => x.message)}`);
  }
}

/** The engine events an app's window got for a view (frames and states). */
async function viewEvents(app, view, since = 0) {
  return (await events(app, EV, since)).filter((e) => e.view === view);
}

async function frames(app, view, since = 0) {
  return (await viewEvents(app, view, since)).filter((e) => e.type === "screen-frame");
}

async function waitFrame(app, view, pred, what, ms = 30_000, since = 0) {
  let found = null;
  await eventually(
    what,
    async () => {
      found = (await frames(app, view, since)).reverse().find(pred) ?? null;
      return !!found;
    },
    ms,
    async () => dump("last frames", (await frames(app, view, since)).slice(-3).map((f) => ({ url: f.meta?.url, tab: f.meta?.tab, tabs: f.meta?.tabs?.length, colors: f.colors, control: f.meta?.control, err: f.decodeError }))),
  );
  return found;
}

async function input(app, view, list) {
  await app.invoke("screen_input", { view, events: list });
}

const click = (x, y) => [
  { t: "move", x, y },
  { t: "down", x, y, button: "left", count: 1 },
  { t: "up", x, y, button: "left", count: 1 },
];

/** The server's web viewer for a link, in a headless Chromium of its own. */
async function webViewer(link) {
  viewerBrowser ??= await chromium.launch({ headless: true });
  const ctx = await viewerBrowser.newContext({ viewport: { width: 1200, height: 900 }, locale: "en-US" });
  const page = await ctx.newPage();
  await page.goto(link);
  return page;
}

const pillText = (page, id) => page.locator(`#${id}`).textContent();

async function clickCanvas(page, fx, fy) {
  const box = await page.locator("#screen").boundingBox();
  await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
}

before(async () => {
  srv = await startSyncServer({ name: "sync-live" });
  web = await webServer(PAGES);
  A = await startAppRetry({ name: "sync-la" });
  B = await startAppRetry({ name: "sync-lb" });
  await captureEvents(A, EV, 600);
  await captureEvents(B, EV, 600);
});

after(async () => {
  await viewerBrowser?.close().catch(() => {});
  for (const app of [A, B]) {
    if (!app) continue;
    await app.invoke("mirror_stop").catch(() => {});
    for (const p of await app.invoke("profiles_list").catch(() => [])) if (p.running) await app.stopProfile(p.id).catch(() => {});
  }
  await A?.stop();
  await B?.stop();
  await web?.close();
  await srv?.stop();
});

describe("live view, mirroring and shared sessions", { timeout: 1_500_000 }, () => {
  it("opens a Camoucat and a Camouwolf profile, both accounts signed in and in one team", { timeout: 300_000 }, async () => {
    const a = await A.invoke("sync_register", { input: { server: srv.url, ...ALICE, invite: "" } });
    S.alice = a.account;
    const inv = await A.invoke("sync_admin", { method: "POST", path: "/admin/invites", body: { days: 1, note: "Bob" } });
    const b = await B.invoke("sync_register", { input: { server: srv.url, ...BOB, invite: inv.code } });
    S.bob = b.account;
    S.team = (await A.invoke("sync_team_create", { name: "Live team" })).id;
    const found = await A.invoke("sync_team_lookup", { email: BOB.email });
    S.bobKey = found.publicKey;
    await A.invoke("sync_team_add", { team: S.team, userId: found.id, publicKey: found.publicKey, role: "member", folders: [] });
    for (const [k, engine] of [
      ["c", "camoucat"],
      ["w", "camouwolf"],
    ]) {
      const p = await A.createProfile({ name: `Live ${engine}`, engine });
      const h = await A.launch(p.id);
      S.h[k] = { id: p.id, engine, ...h };
    }
    assert.ok(S.h.c.page && S.h.w.page);
  });

  for (const [k, label] of [
    ["c", "Camoucat"],
    ["w", "Camouwolf"],
  ]) {
    it(`shows a running ${label} profile live in the app and drives it from there (48)`, { timeout: 240_000 }, async () => {
      const h = S.h[k];
      await h.page.goto(`${web.url}/paint?c=00c000`);
      const t0 = Date.now();
      const { view } = await A.invoke("screen_open", { profileId: h.id });
      assert.ok(view);
      const first = await waitFrame(A, view, (f) => f.meta?.url?.includes("/paint?c=00c000") && near(f.colors?.center, [0, 192, 0]), "a green picture of the page", 30_000, t0);
      assert.ok(first.jpeg && first.width >= 200 && first.height >= 150, dump("frame", first));
      assert.ok(first.meta.w > 0 && first.meta.h > 0 && first.meta.tabs.length >= 1 && first.meta.title === "paint 00c000", dump("meta", first.meta));
      // The page changes by itself: the picture follows.
      await h.page.evaluate(() => (document.body.style.background = "rgb(0,0,255)"));
      await waitFrame(A, view, (f) => near(f.colors?.center, [0, 0, 255]), "the blue picture", 15_000, t0);

      // Address, back, forward, reload.
      await input(A, view, [{ t: "nav", action: "goto", url: `${web.url}/live` }]);
      await waitFrame(A, view, (f) => f.meta?.url === `${web.url}/live` && f.meta?.title === "Live page", "the live page after goto", 20_000, t0);
      await input(A, view, [{ t: "nav", action: "back" }]);
      await eventually("back to the paint page", async () => h.page.url().includes("/paint?c=00c000"), 15_000, async () => h.page.url());
      await input(A, view, [{ t: "nav", action: "forward" }]);
      await eventually("forward to the live page", async () => h.page.url() === `${web.url}/live`, 15_000, async () => h.page.url());
      const loads = () => web.requests.filter((r) => r.url === "/live").length;
      const before = loads();
      await input(A, view, [{ t: "nav", action: "reload" }]);
      await eventually("the reload", async () => loads() > before, 15_000);
      await eventually("the page ready again", async () => (await h.page.evaluate(() => document.body?.dataset.clicks).catch(() => "")) === "0", 15_000, async () =>
        h.page.evaluate(() => [location.href, document.readyState, document.body?.dataset.clicks]).catch((e) => e.message),
      );

      // Mouse: a click on the lower half turns it red.
      const t1 = Date.now();
      await input(A, view, click(0.5, 0.75));
      await eventually("the click to reach the page", async () => (await clicksOf(h.page)) === 1, 15_000, async () => clicksOf(h.page));
      await waitFrame(A, view, (f) => near(f.colors?.bottom, [220, 20, 60]), "the red lower half in the picture", 15_000, t1);
      // Keys: into the box at the top.
      await input(A, view, [...click(0.5, 0.12), { t: "text", text: "hello live" }, { t: "key", key: "Enter" }]);
      await eventually("the typed text in the page", async () => (await h.page.evaluate(() => document.getElementById("t").value)) === "hello live", 15_000, async () =>
        h.page.evaluate(() => document.getElementById("t").value),
      );
      await eventually("the Enter key", async () => (await keysOf(h.page)).includes("Enter"), 10_000, async () => keysOf(h.page));
      // Wheel.
      await input(A, view, [{ t: "wheel", x: 0.5, y: 0.75, dx: 0, dy: 900 }]);
      await eventually("the page to scroll", async () => (await h.page.evaluate(() => window.scrollY)) > 100, 15_000, async () => h.page.evaluate(() => window.scrollY));

      // Tabs: a new one, back to the first, close the second.
      await input(A, view, [{ t: "nav", action: "newTab", url: `${web.url}/paint?c=ff00ff` }]);
      await waitFrame(A, view, (f) => f.meta?.tabs?.length === 2 && f.meta?.tab === 1 && f.meta?.url?.includes("c=ff00ff") && near(f.colors?.center, [255, 0, 255]), "the new tab shown", 20_000);
      await input(A, view, [{ t: "tab", index: 0 }]);
      await waitFrame(A, view, (f) => f.meta?.tab === 0 && f.meta?.url === `${web.url}/live`, "the first tab shown again", 20_000);
      await input(A, view, [{ t: "tab", index: 1 }]);
      await waitFrame(A, view, (f) => f.meta?.tab === 1, "the second tab shown", 20_000);
      await input(A, view, [{ t: "nav", action: "closeTab" }]);
      await waitFrame(A, view, (f) => f.meta?.tabs?.length === 1 && f.meta?.url === `${web.url}/live`, "one tab left, shown", 20_000);
      await eventually("the browser to have one tab again", async () => h.context.pages().length === 1, 10_000, async () => h.context.pages().map((x) => x.url()));

      // Closed: no more pictures.
      await A.invoke("screen_close", { view });
      await sleep(1000);
      const n = (await frames(A, view)).length;
      await h.page.evaluate(() => (document.getElementById("pad").style.background = "rgb(0,128,0)"));
      await sleep(2500);
      assert.equal((await frames(A, view)).length, n, "no pictures after the view closed");
      const gone = await invokeError(A, "screen_input", { view, events: click(0.5, 0.5) });
      assert.match(gone ?? "", /closed|not_found/, `input to a closed view: ${gone}`);
    });
  }

  describe("a shared session of the Camouwolf profile (88)", () => {
    it("makes a link with its key after #, sends it to a team member, and both the app and the web page show the session", { timeout: 180_000 }, async () => {
      const h = S.h.w;
      await h.page.goto(`${web.url}/live`);
      await captureEvents(B, "sync://shares");
      const r = await A.invoke("share_start", { profileId: h.id, control: true, minutes: 15, invitees: [{ userId: S.bob.userId, publicKey: S.bobKey }] });
      S.share = r;
      assert.match(r.link, new RegExp(`^${srv.url}/s/${r.id}#k=[A-Za-z0-9_-]{43}$`), r.link);
      assert.equal(r.sent, 1);
      const left = r.expiresAt - Date.now() / 1000;
      assert.ok(left > 14 * 60 && left <= 15 * 60 + 5, `expires in ${left} s`);
      // The key never reaches the server.
      const key = r.link.split("#k=")[1];
      assert.deepEqual(srv.filesContaining(key), [], "the server's files do not hold the link's key");
      // Bob is told and has it in "Sent to you".
      await eventually("Bob's app to hear of it", async () => (await events(B, "sync://shares")).length > 0, 30_000);
      const inbox = await B.invoke("share_inbox");
      const item = inbox.items.find((x) => x.shareId === r.id);
      assert.ok(item, dump("inbox", inbox));
      assert.equal(item.link, r.link);
      assert.equal(item.profileName, "Live camouwolf");
      assert.equal(item.from, "Alice");
      // Bob watches in his app.
      const t0 = Date.now();
      const j = await B.invoke("share_join", { link: item.link });
      S.bobView = j.view;
      await waitFrame(B, j.view, (f) => f.meta?.url === `${web.url}/live` && f.meta?.control === true, "the shared picture in Bob's app", 30_000, t0);
      // And someone without the app, in a browser.
      S.web = await webViewer(r.link);
      await eventually("the web page to show the session", async () => (await pillText(S.web, "state")) === "Live" && (await S.web.locator("#screen.on").count()) === 1, 30_000, async () =>
        dump("web viewer", { state: await pillText(S.web, "state"), note: await S.web.locator("#note").textContent() }),
      );
      assert.equal(await pillText(S.web, "mode"), "You can control");
      assert.equal(await S.web.evaluate(() => location.hash), "", "the key left the address bar");
      await eventually("two viewers counted", async () => (await A.invoke("share_list")).shares.find((s) => s.id === r.id)?.viewers === 2, 30_000, async () => dump("shares", await A.invoke("share_list")));
      const mine = (await A.invoke("share_list")).shares.find((s) => s.id === r.id);
      assert.equal(mine.link, r.link);
      assert.equal(mine.here, true);
      assert.deepEqual(mine.sentTo?.length, 1);
    });

    it("lets the viewers drive the browser when allowed", { timeout: 120_000 }, async () => {
      const h = S.h.w;
      const clicks = () => clicksOf(h.page);
      const start = await clicks();
      // From Bob's app.
      await input(B, S.bobView, click(0.5, 0.75));
      await eventually("Bob's click on Alice's page", async () => (await clicks()) === start + 1, 15_000, clicks);
      // From the web page: a click, then typing into the box.
      await clickCanvas(S.web, 0.5, 0.75);
      await eventually("the web viewer's click on Alice's page", async () => (await clicks()) === start + 2, 15_000, clicks);
      await clickCanvas(S.web, 0.5, 0.12);
      await sleep(500);
      await S.web.keyboard.type("from web");
      await eventually("the web viewer's typing", async () => (await h.page.evaluate(() => document.getElementById("t").value)).endsWith("from web"), 15_000, async () =>
        h.page.evaluate(() => document.getElementById("t").value),
      );
    });

    it("blocks the viewers' input once switched to view only", { timeout: 120_000 }, async () => {
      const h = S.h.w;
      await A.invoke("share_update", { id: S.share.id, control: false });
      await eventually("the web page to say view only", async () => (await pillText(S.web, "mode")) === "View only", 20_000, async () => pillText(S.web, "mode"));
      await waitFrame(B, S.bobView, (f) => f.meta?.control === false, "Bob's app to get view-only pictures", 20_000);
      const clicks = await clicksOf(h.page);
      const text = await h.page.evaluate(() => document.getElementById("t").value);
      await clickCanvas(S.web, 0.5, 0.75);
      await S.web.keyboard.type("blocked");
      await input(B, S.bobView, click(0.5, 0.75));
      await sleep(3000);
      assert.equal(await clicksOf(h.page), clicks, "no click got through");
      assert.equal(await h.page.evaluate(() => document.getElementById("t").value), text, "no typing got through");
      assert.equal(await S.web.locator("#url").isDisabled(), true, "the address box is off");
      await A.invoke("share_update", { id: S.share.id, control: true });
      await eventually("control again", async () => (await pillText(S.web, "mode")) === "You can control", 20_000);
    });

    it("tells a page with the wrong key so, instead of showing nothing", { timeout: 60_000 }, async () => {
      const wrong = S.share.link.replace(/#k=.*/, `#k=${Buffer.alloc(32, 9).toString("base64url")}`);
      const p = await webViewer(wrong);
      await eventually("the wrong-key message", async () => (await pillText(p, "state")) === "The link is wrong or misses the part after #", 20_000, async () => pillText(p, "state"));
      assert.equal(await p.locator("#screen.on").count(), 0, "no picture");
      const none = await webViewer(S.share.link.replace(/#k=.*/, ""));
      assert.equal(await pillText(none, "state"), "The link is wrong or misses the part after #");
      await p.context().close();
      await none.context().close();
    });

    it("ends for everyone when stopped, and a late viewer is refused", { timeout: 120_000 }, async () => {
      const t0 = Date.now();
      await A.invoke("share_stop", { id: S.share.id });
      await eventually("the web page to say it stopped", async () => (await pillText(S.web, "state")) === "Sharing stopped", 20_000, async () => pillText(S.web, "state"));
      await eventually("Bob's app view to end", async () => (await viewEvents(B, S.bobView, t0)).some((e) => e.type === "screen-state" && e.state === "ended" && e.reason === "stopped"), 20_000, async () =>
        dump("Bob's view", (await viewEvents(B, S.bobView, t0)).filter((e) => e.type === "screen-state")),
      );
      assert.equal((await B.invoke("share_inbox")).items.some((x) => x.shareId === S.share.id), false, "gone from Bob's list");
      assert.equal((await A.invoke("share_list")).shares.some((x) => x.id === S.share.id), false);
      const late = await webViewer(S.share.link);
      await eventually("the late viewer refused", async () => (await pillText(late, "state")) === "Sharing stopped", 20_000, async () => pillText(late, "state"));
      await late.context().close();
      await S.web.context().close();
    });
  });

  describe("mirroring the Camouwolf profile into the Camoucat one (47)", () => {
    it("does in the follower what is done in the main profile: typing, ticking, choosing, clicking, scrolling, links", { timeout: 180_000 }, async () => {
      const lead = S.h.w;
      const fol = S.h.c;
      await Promise.all([lead.page.goto(`${web.url}/form`), fol.page.goto(`${web.url}/form`)]);
      await fol.page.evaluate(() => scrollTo(0, 0));
      const t0 = Date.now();
      const st = await A.invoke("mirror_start", { leader: lead.id, followers: [fol.id], scroll: true, delayMs: [0, 0] });
      assert.equal(st.on, true, dump("mirror", st));
      assert.equal(st.followers[0].id, fol.id);
      await eventually("the started event", async () => (await events(A, EV, t0)).some((e) => e.type === "mirror" && e.op === "started"), 10_000);
      const p = lead.page;
      await p.click("#name");
      await p.keyboard.type("mirror text", { delay: 30 });
      await p.check("#agree");
      await p.selectOption("#color", "green");
      await p.click("#big");
      const f = fol.page;
      const state = () =>
        f.evaluate(() => ({ name: document.getElementById("name").value, agree: document.getElementById("agree").checked, color: document.getElementById("color").value, pressed: Number(document.getElementById("big").dataset.pressed) }));
      await eventually("the follower to do the same", async () => {
        const s = await state();
        return s.name === "mirror text" && s.agree && s.color === "green" && s.pressed === 1;
      }, 30_000, async () => dump("follower", { state: await state(), mirror: await A.invoke("mirror_status") }));
      await p.mouse.move(400, 400);
      await p.mouse.wheel(0, 1500);
      await eventually("the follower to scroll as far down (as a share of the page)", async () => {
        const [a, b] = await Promise.all([p.evaluate(() => scrollY / (document.documentElement.scrollHeight - innerHeight)), f.evaluate(() => scrollY / (document.documentElement.scrollHeight - innerHeight))]);
        return a > 0.2 && Math.abs(a - b) < 0.05;
      }, 20_000, async () => dump("scroll", [await p.evaluate(() => scrollY), await f.evaluate(() => scrollY)]));
      await p.click("#next");
      await eventually("the follower to follow the link", async () => f.url() === `${web.url}/second`, 20_000, async () => f.url());
      // A new tab and its closing.
      const np = await lead.context.newPage();
      await np.goto(`${web.url}/paint?c=123456`);
      await eventually("the follower to open the tab", async () => fol.context.pages().some((x) => x.url() === `${web.url}/paint?c=123456`), 20_000, async () => dump("follower tabs", fol.context.pages().map((x) => x.url())));
      let s = await A.invoke("mirror_status");
      assert.equal(s.followers[0].missed, 0, dump("status", s));
      assert.ok(s.followers[0].done >= 7, dump("status", s));
      S.mirrorStart = Date.now();
      await np.close();
      S.tabClosedOnFollower = await waitUntil(async () => !fol.context.pages().some((x) => x.url() === `${web.url}/paint?c=123456`), "the follower to close the tab", 20_000)
        .then(() => true)
        .catch(() => false);
      s = await A.invoke("mirror_status");
      S.closeDiag = dump("follower tabs / mirror", {
        tabs: fol.context.pages().map((x) => x.url()),
        status: s,
        events: (await events(A, EV, S.mirrorStart)).filter((e) => e.type === "mirror"),
      });
      // Leave the follower as the main profile is, for the steps after.
      for (const x of fol.context.pages()) if (x.url() === `${web.url}/paint?c=123456`) await x.close();
    });

    it("closes in the follower a tab closed in the main profile", () => {
      assert.ok(S.tabClosedOnFollower !== undefined, "measured in the step before");
      assert.ok(S.tabClosedOnFollower, `the main profile closed its second tab; 20 s later the follower still had it open, and the engine sent no mirror "step" for it (the recorder's closePage never reached mirror.ts). ${S.closeDiag}`);
    });

    it("stops following when stopped, and ends by itself when the main profile closes", { timeout: 180_000 }, async () => {
      const lead = S.h.w;
      const fol = S.h.c;
      const t0 = Date.now();
      await A.invoke("mirror_stop");
      await eventually("the ended event", async () => (await events(A, EV, t0)).some((e) => e.type === "mirror" && e.op === "ended" && e.reason === "stopped"), 10_000);
      assert.equal((await A.invoke("mirror_status")).on, false);
      const was = fol.page.url();
      await lead.page.goto(`${web.url}/paint?c=abcdef`);
      await sleep(2500);
      assert.equal(fol.page.url(), was, "the follower stays put once the mirror stopped");
      // Again, then the main profile closes.
      await A.invoke("mirror_start", { leader: lead.id, followers: [fol.id], scroll: false, delayMs: [0, 0] });
      const t1 = Date.now();
      await lead.browser.close().catch(() => {});
      await A.stopProfile(lead.id);
      await eventually("the mirror to end with the main profile", async () => (await events(A, EV, t1)).some((e) => e.type === "mirror" && e.op === "ended" && e.reason === "leader_closed"), 30_000, async () =>
        dump("mirror events", (await events(A, EV, t1)).filter((e) => e.type === "mirror")),
      );
      assert.equal((await A.invoke("mirror_status")).on, false);
    });
  });

  it("ends a share and a live view when the shared Camoucat profile closes (88, 48)", { timeout: 180_000 }, async () => {
    const h = S.h.c;
    await h.page.goto(`${web.url}/paint?c=00c000`);
    const r = await A.invoke("share_start", { profileId: h.id, control: false, minutes: 15, invitees: [] });
    const page = await webViewer(r.link);
    await eventually("the web page to show the Camoucat session", async () => (await page.locator("#screen.on").count()) === 1, 30_000, async () => pillText(page, "state"));
    assert.equal(await pillText(page, "mode"), "View only");
    const { view } = await A.invoke("screen_open", { profileId: h.id });
    const t0 = Date.now();
    await h.browser.close().catch(() => {});
    await A.stopProfile(h.id);
    await eventually("the web page to say the session is over", async () => ["Sharing stopped", "The session is gone"].includes(await pillText(page, "state")), 30_000, async () => pillText(page, "state"));
    await eventually("the app's view to end", async () => (await viewEvents(A, view, t0)).some((e) => e.type === "screen-state" && e.state === "ended"), 20_000);
    assert.equal((await A.invoke("share_list")).shares.some((x) => x.id === r.id), false, "the share is over on the server");
    await page.context().close();
  });
});
