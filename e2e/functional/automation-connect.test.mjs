// PLAN group I (75-77): connecting automation to running profiles on both
// engines (Playwright, CDP, several clients at once), the code samples shown
// in Automation > API (they are run, not only read), and the Node and Python
// SDKs against the real app.

import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { playwright, root, webServer } from "./harness.mjs";
import * as A from "./automation-helpers.mjs";

const T = { timeout: 600_000 };
// The repository's own playwright-core: another version than the engine's 1.62.
const otherPlaywright = createRequire(path.join(root, "package.json"))("playwright-core");
const otherVersion = JSON.parse(fs.readFileSync(path.join(root, "node_modules", "playwright-core", "package.json"), "utf8")).version;

describe("connecting automation, code samples and SDKs (PLAN 75-77)", { timeout: 3_600_000 }, () => {
  let app;
  let web;
  let cat;
  let wolf;
  let env; // for programs run against the app

  const api = async (method, route, body) => {
    const r = await A.raw(app, method, route, { body });
    assert.ok(r.status >= 200 && r.status < 300, `${method} ${route}: ${r.status} ${r.text.slice(0, 400)}`);
    return r.json;
  };
  const running = async (id) => (await app.profile(id)).running;
  const pageAt = async (browser, suffix) => {
    let page;
    await A.waitUntil(() => (page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().endsWith(suffix))), `a page at ${suffix}`, 30_000);
    return page;
  };
  const stopped = async (id) => {
    if (await running(id)) await api("POST", `/api/v1/profiles/${id}/stop`);
    await A.waitUntil(async () => !(await running(id)), `profile ${id} to close`, 60_000);
  };

  before(async () => {
    web = await webServer(A.formRoutes());
    app = await A.startAutomationApp({ name: "automation-connect", settings: { language: "en" } });
    cat = (await api("POST", "/api/v1/profiles", { name: "Cat One", engine: "camoucat" })).items[0];
    wolf = (await api("POST", "/api/v1/profiles", { name: "Wolf One", engine: "camouwolf" })).items[0];
    env = { PATH: process.env.PATH, HOME: app.home, LANG: "C.UTF-8" };
    await api("POST", "/api/v1/recipes", {
      name: "Prices",
      steps: [
        { action: "navigate", url: `${web.url}/items` },
        { action: "extract", selector: "li.item", multiple: true, fields: [{ name: "fruit", selector: ".n" }, { name: "price", selector: ".p" }] },
      ],
    });
  }, { timeout: 1_200_000 }); // waits for a free app slot too

  after(async () => {
    await app?.stop();
    await A.closeServers(web);
  });

  test("Camoucat: two Playwright clients share the running profile; disconnecting leaves it open", T, async () => {
    const s = await api("POST", `/api/v1/profiles/${cat.id}/start`, { url: `${web.url}/form` });
    const ws = s.automation.playwright.wsEndpoint;
    assert.equal(s.automation.playwright.browserType, "firefox");
    assert.equal(s.automation.playwright.version.split(".").slice(0, 2).join("."), "1.62", "the endpoint is for Playwright 1.62");
    const [b1, b2] = await Promise.all([playwright.firefox.connect(ws, { timeout: 60_000 }), playwright.firefox.connect(ws, { timeout: 60_000 })]);
    try {
      assert.equal(b1.contexts().length, 1, "client 1 sees the profile's one context");
      assert.equal(b2.contexts().length, 1, "client 2 sees the profile's one context");
      const p1 = await pageAt(b1, "/form");
      const p2 = await pageAt(b2, "/form");
      await p1.fill("#email", "shared@x.test");
      assert.equal(await p2.inputValue("#email"), "shared@x.test", "client 2 sees what client 1 typed: the same page");
      assert.equal(await p1.evaluate(() => navigator.webdriver), false, "navigator.webdriver is false");
      await b1.close();
      assert.equal(await running(cat.id), true, "the profile stays open when a client disconnects");
      const np = await b2.contexts()[0].newPage();
      await np.goto(`${web.url}/items`);
      assert.equal(await np.title(), "Items", "client 2 still works after client 1 left");
    } finally {
      await b1.close().catch(() => {});
      await b2.close().catch(() => {});
    }
    assert.equal(await running(cat.id), true, "the profile stays open when every client left");
    const again = await api("POST", `/api/v1/profiles/${cat.id}/start`, {});
    assert.equal(again.started, false);
    assert.equal(again.automation.playwright.wsEndpoint, ws, "start on an open profile gives the same endpoint");
    const b3 = await playwright.firefox.connect(ws, { timeout: 60_000 });
    try {
      const urls = b3.contexts()[0].pages().map((p) => p.url());
      assert.ok(urls.some((u) => u.endsWith("/items")), `a new client sees the tab the last one opened: ${urls}`);
    } finally {
      await b3.close();
    }
    await stopped(cat.id);
  });

  test("Camouwolf: Playwright connect, connectOverCDP (Playwright 1.62 and another version) and raw CDP at the same time", T, async () => {
    const s = await api("POST", `/api/v1/profiles/${wolf.id}/start`, { remoteDebugging: true, url: `${web.url}/form` });
    const { playwright: pw, cdp } = s.automation;
    assert.equal(pw.browserType, "chromium");
    assert.ok(cdp?.url && cdp?.wsEndpoint, `remoteDebugging gives a CDP endpoint: ${JSON.stringify(cdp)}`);
    const bind = await playwright.chromium.connect(pw.wsEndpoint, { timeout: 60_000 });
    const over = await playwright.chromium.connectOverCDP(cdp.url, { timeout: 60_000 });
    const over2 = await otherPlaywright.chromium.connectOverCDP(cdp.wsEndpoint, { timeout: 60_000 });
    try {
      const p1 = await pageAt(bind, "/form");
      const p2 = await pageAt(over, "/form");
      const p3 = await pageAt(over2, "/form");
      await p1.fill("#email", "wolf@x.test");
      assert.equal(await p2.inputValue("#email"), "wolf@x.test", "connectOverCDP (1.62) sees the same page");
      assert.equal(await p3.inputValue("#email"), "wolf@x.test", `connectOverCDP (${otherVersion}) sees the same page`);
      assert.equal(await p1.evaluate(() => navigator.webdriver), false, "navigator.webdriver is false");
      const targets = await new Promise((resolve, reject) => {
        const ws = new WebSocket(cdp.wsEndpoint);
        ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Target.getTargets" }));
        ws.onmessage = (m) => {
          ws.close();
          resolve(JSON.parse(m.data));
        };
        ws.onerror = (e) => reject(new Error(`raw CDP: ${e.message ?? e.type}`));
      });
      assert.ok(targets.result?.targetInfos?.some((t) => t.url.endsWith("/form")), `raw CDP lists the page: ${JSON.stringify(targets).slice(0, 300)}`);
    } finally {
      await bind.close().catch(() => {});
      await over.close().catch(() => {});
      await over2.close().catch(() => {});
    }
    assert.equal(await running(wolf.id), true, "the profile stays open after every client left");
    await stopped(wolf.id);
  });

  test(`a Playwright other than 1.62 (here ${otherVersion}): the API page says the truth about it`, T, async () => {
    // Playwright's own server (1.62) does not check the client's version, and the
    // app adds no check (refusing would break scripts that work today). The API page
    // must then not promise a refusal: it asks for 1.62.x and says others are not supported.
    const results = {};
    for (const p of [cat, wolf]) {
      const s = await api("POST", `/api/v1/profiles/${p.id}/start`, { headless: true, url: `${web.url}/items` });
      const type = s.automation.playwright.browserType;
      try {
        const b = await otherPlaywright[type].connect(s.automation.playwright.wsEndpoint, { timeout: 30_000 });
        try {
          const page = await pageAt(b, "/items");
          results[p.engine] = `connected and works (page title "${await page.title()}")`;
        } catch (e) {
          results[p.engine] = `connected, then failed: ${e.message.split("\n")[0]}`;
        } finally {
          await b.close().catch(() => {});
        }
      } catch (e) {
        results[p.engine] = `refused: ${e.message.split("\n")[0]}`;
      }
      await stopped(p.id);
    }
    await A.readSample(app, cat.id, "node");
    const text = await app.session.run("return document.body.innerText");
    const note = text.split("\n").find((l) => /Playwright \d+\.\d+\.x/.test(l)) ?? "";
    assert.match(note, /Playwright 1\.62\.x/, `the API page names the engine's Playwright line: ${JSON.stringify(note)}`);
    assert.match(note, /not supported/, `and says other versions are not supported: ${JSON.stringify(note)}`);
    const connected = Object.entries(results).filter(([, r]) => !/^refused/.test(r));
    if (connected.length) {
      assert.doesNotMatch(note, /refused/i, `BUG (docs): the API page says other Playwright versions are refused, but Playwright ${otherVersion}: ${JSON.stringify(results)}`);
    }
  });

  test("the Node.js sample in Automation > API hides the token until asked, has the right address, token and profile, and runs on both engines", T, async () => {
    for (const p of [cat, wolf]) {
      const { masked, shown } = await A.readSample(app, p.id, "node");
      assert.ok(!masked.includes(app.apiToken), "the token is masked until 'Show the token'");
      assert.ok(shown.includes(`const API = "http://127.0.0.1:${app.apiPort}/api/v1";`), `the API address:\n${shown}`);
      assert.ok(shown.includes(`const TOKEN = "${app.apiToken}";`), "the token");
      assert.ok(shown.includes(`const PROFILE = "${p.id}"; // ${p.name}`), "the profile id and name");
      const type = p.engine === "camouwolf" ? "chromium" : "firefox";
      assert.ok(shown.includes(`import { ${type} } from "playwright-core";`), `the ${type} import for ${p.engine}`);
      // Run it as shown, on a local page instead of example.com.
      const code = shown.replace("https://example.com", `${web.url}/form`);
      assert.notEqual(code, shown, "the sample opens example.com, swapped for a local page");
      const dir = A.scratch(app, `node-sample-${p.engine}`);
      A.linkPlaywright(dir, root);
      fs.writeFileSync(path.join(dir, "sample.mjs"), code);
      const before = web.requests.filter((r) => r.url === "/form").length;
      const r = await A.runAsync(process.execPath, ["sample.mjs"], { cwd: dir, env, timeoutMs: 300_000 });
      assert.equal(r.code, 0, `the ${p.engine} sample exits 0:\n${r.stdout}\n${r.stderr}`);
      assert.equal(r.stdout.trim(), "Sign up", `it prints the page title:\n${r.stdout}\n${r.stderr}`);
      assert.ok(web.requests.filter((x) => x.url === "/form").length > before, "the browser loaded the page");
      assert.equal(await running(p.id), false, "the sample's last call closed the profile");
    }
  });

  test("the cURL sample's commands run as shown", T, async () => {
    const { shown } = await A.readSample(app, cat.id, "curl");
    const commands = shown
      .replace(/\\\n\s*/g, " ")
      .split("\n")
      .filter((l) => l.startsWith("curl "));
    assert.equal(commands.length, 4, `four commands:\n${shown}`);
    for (const c of commands) {
      assert.ok(c.includes(`http://127.0.0.1:${app.apiPort}/api/v1/profiles`), `the address in: ${c}`);
      assert.ok(c.includes(`Authorization: Bearer ${app.apiToken}`), `the token in: ${c}`);
    }
    const out = [];
    for (const c of commands) {
      const r = await A.runAsync("bash", ["-c", `${c} --silent --max-time 240`], { env, timeoutMs: 300_000 });
      assert.equal(r.code, 0, `curl exits 0: ${c}\n${r.stderr}`);
      out.push(JSON.parse(r.stdout));
    }
    assert.ok(out[0].items.some((x) => x.id === cat.id), "1: the profiles");
    assert.match(out[1].automation?.playwright?.wsEndpoint ?? "", /^ws:/, `2: start gives the endpoint: ${JSON.stringify(out[1]).slice(0, 300)}`);
    assert.equal(out[2].stopped, true, "3: stop");
    assert.equal(await running(cat.id), false, "the profile is closed again");
    const made = out[3].items?.[0];
    if (made) await A.raw(app, "DELETE", `/api/v1/profiles/${made.id}?permanent=true`);
    assert.equal(
      made?.name,
      "Shop 9",
      `BUG: the cURL sample's last command ("A new profile with a proxy, in a group") fails out of the box: ${JSON.stringify(out[3])}; ` +
        'it names the group "Shop", which a fresh install does not have (src/lib/automation.ts curl sample; the same "Shop" group in sdk/README.md)',
    );
  });

  test("the Python sample has the right values, compiles, and its calls start and stop the profile", T, async () => {
    const { shown } = await A.readSample(app, cat.id, "python");
    assert.ok(shown.includes(`API = "http://127.0.0.1:${app.apiPort}/api/v1"`), `the address:\n${shown}`);
    assert.ok(shown.includes(`TOKEN = "${app.apiToken}"`), "the token");
    assert.ok(shown.includes(`PROFILE = "${cat.id}"`), "the profile");
    assert.ok(shown.includes("p.firefox.connect(ws)"), "Camoucat uses p.firefox");
    const dir = A.scratch(app, "python-sample");
    const file = path.join(dir, "sample.py");
    fs.writeFileSync(file, shown.replace("https://example.com", `${web.url}/form`));
    const comp = await A.runAsync("python3", ["-I", "-m", "py_compile", file], { env });
    assert.equal(comp.code, 0, `it compiles:\n${comp.stderr}`);
    // No Python Playwright here: a stand-in prints the endpoint the sample got,
    // and the real (Node) Playwright drives the browser through it meanwhile.
    const stub = path.join(dir, "stub", "playwright");
    fs.mkdirSync(stub, { recursive: true });
    fs.writeFileSync(path.join(stub, "__init__.py"), "");
    fs.writeFileSync(
      path.join(stub, "sync_api.py"),
      `import sys
class _Page:
    def goto(self, url): print("GOTO " + url, flush=True)
    def title(self): return "stub title"
class _Context:
    pages = []
    def new_page(self): return _Page()
class _Browser:
    def __init__(self): self.contexts = [_Context()]
    def close(self): print("CLOSED", flush=True)
class _Type:
    def __init__(self, name): self.name = name
    def connect(self, ws):
        print("CONNECT " + self.name + " " + ws, flush=True)
        sys.stdin.readline()
        return _Browser()
class _PW:
    firefox = _Type("firefox"); chromium = _Type("chromium"); webkit = _Type("webkit")
class sync_playwright:
    def __enter__(self): return _PW()
    def __exit__(self, *a): return False
`,
    );
    let title = null;
    const r = await A.runAsync(
      "python3",
      ["-I", "-c", "import sys, runpy; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name='__main__')", path.join(dir, "stub"), file],
      {
        env,
        timeoutMs: 300_000,
        onLine: async (line) => {
          const m = /^CONNECT firefox (ws:\S+)$/.exec(line);
          if (!m) return undefined;
          const b = await playwright.firefox.connect(m[1], { timeout: 60_000 });
          try {
            const page = await b.contexts()[0].newPage();
            await page.goto(`${web.url}/form`);
            title = await page.title();
          } finally {
            await b.close();
          }
          return "go\n";
        },
      },
    );
    assert.equal(r.code, 0, `the sample exits 0:\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /^CONNECT firefox ws:\/\/127\.0\.0\.1:\d+\//m, "it got the endpoint from /start");
    assert.equal(title, "Sign up", "that endpoint drives the profile");
    assert.ok(r.stdout.includes(`GOTO ${web.url}/form`) && r.stdout.includes("stub title") && r.stdout.includes("CLOSED"), r.stdout);
    assert.equal(await running(cat.id), false, "its last call closed the profile");
  });

  test("the Puppeteer sample is for Camouwolf: remote debugging and the CDP endpoint", T, async () => {
    const { shown } = await A.readSample(app, wolf.id, "puppeteer");
    assert.ok(shown.includes(`const PROFILE = "${wolf.id}";`), "the profile");
    assert.ok(shown.includes("{ remoteDebugging: true }") && shown.includes("automation.cdp.wsEndpoint"), `it opens the DevTools port and uses it:\n${shown}`);
  });

  test("Save the SDK writes the Node and Python SDKs; the Node SDK and its sample list, create, start, connect, run and stop", T, async () => {
    const dir = A.scratch(app, "node-sdk");
    A.linkPlaywright(dir, root);
    await app.invoke("api_save_sdk", { kind: "node", path: path.join(dir, "camou-manager.mjs") });
    await app.invoke("api_save_sdk", { kind: "python", path: path.join(dir, "camou_manager.py") });
    const same = (a, b) => fs.readFileSync(path.join(dir, a), "utf8") === fs.readFileSync(path.join(root, "sdk", b), "utf8");
    assert.ok(same("camou-manager.mjs", "node/camou-manager.mjs"), "the Node SDK as shipped");
    assert.ok(same("camou-manager.d.ts", "node/camou-manager.d.ts"), "its types next to it");
    assert.ok(same("camou_manager.py", "python/camou_manager.py"), "the Python SDK as shipped");

    // The "Node.js + SDK" sample as shown, on a local page.
    const { shown } = await A.readSample(app, cat.id, "nodeSdk");
    assert.ok(shown.includes(`const PROFILE = "${cat.id}";`), "the profile");
    fs.writeFileSync(path.join(dir, "sample.mjs"), shown.replace("https://example.com", `${web.url}/items`));
    const s = await A.runAsync(process.execPath, ["sample.mjs"], { cwd: dir, env: { ...env, CAMOU_MANAGER_DATA: app.data }, timeoutMs: 300_000 });
    assert.equal(s.code, 0, `the SDK sample exits 0:\n${s.stdout}\n${s.stderr}`);
    assert.equal(s.stdout.trim(), "Items", "it prints the page title");
    assert.equal(await running(cat.id), false, "cm.stop closed the profile");

    fs.writeFileSync(
      path.join(dir, "full.mjs"),
      `import * as playwright from "playwright-core";
import { ApiError, CamouManager } from "./camou-manager.mjs";
const out = {};
const cm = new CamouManager();
out.url = cm.url;
out.status = (await cm.status()).app.name;
const p = await cm.createProfile({ name: "SDK Node", engine: "camoucat", tags: ["sdk"] });
out.created = [p.name, p.engine];
out.found = (await cm.find("SDK Node"))?.id === p.id;
out.list = (await cm.profiles({ tag: "sdk" })).map((x) => x.name);
const { browser, context } = await cm.connect(playwright, p.id, { headless: true });
const page = context.pages()[0] ?? (await context.newPage());
await page.goto(process.env.WEB + "/form");
out.title = await page.title();
await browser.close();
out.runningAfterDisconnect = (await cm.running()).some((r) => r.id === p.id);
await cm.stop(p.id);
out.runningAfterStop = (await cm.running()).some((r) => r.id === p.id);
const run = await cm.runRecipe("Prices", { profiles: ["SDK Node"], headless: true, outputTable: "SDK out", stepDelayMin: 0, stepDelayMax: 20 });
out.run = [run.state, run.ok, run.rows];
out.rows = (await cm.tableRows("SDK out")).map((r) => r.fruit);
await cm.appendRows("SDK out", [{ fruit: "Kiwi" }]);
out.search = (await cm.tableRows("SDK out", { search: "kiwi" })).length;
try { await cm.profile("nope"); } catch (e) { out.err = [e instanceof ApiError, e.status, e.code]; }
await cm.deleteTable("SDK out");
// A run reports done a moment before the profile it opened is closed (see the recipes tests).
for (let i = 0; i < 240; i++) {
  const v = await cm.profile(p.id);
  if (!v.running && !v.busy) break;
  await new Promise((r) => setTimeout(r, 250));
}
await cm.deleteProfile(p.id, { permanent: true });
out.gone = await cm.profile(p.id).then(() => false, (e) => e.code === "not_found");
console.log(JSON.stringify(out));
`,
    );
    const r = await A.runAsync(process.execPath, ["full.mjs"], { cwd: dir, env: { ...env, CAMOU_MANAGER_DATA: app.data, WEB: web.url }, timeoutMs: 400_000 });
    assert.equal(r.code, 0, `the SDK script exits 0:\n${r.stdout}\n${r.stderr}`);
    const out = JSON.parse(r.stdout.trim().split("\n").at(-1));
    assert.deepEqual(out, {
      url: `http://127.0.0.1:${app.apiPort}`,
      status: "Camou Manager",
      created: ["SDK Node", "camoucat"],
      found: true,
      list: ["SDK Node"],
      title: "Sign up",
      runningAfterDisconnect: true,
      runningAfterStop: false,
      run: ["done", 1, 3],
      rows: ["Apple", "Banana", "Cherry"],
      search: 1,
      err: [true, 404, "not_found"],
      gone: true,
    });
  });

  test("the Python SDK lists, creates, starts, gives a working endpoint to connect(), runs a recipe and stops", T, async () => {
    const dir = A.scratch(app, "python-sdk");
    await app.invoke("api_save_sdk", { kind: "python", path: path.join(dir, "camou_manager.py") });
    fs.writeFileSync(
      path.join(dir, "use.py"),
      `import json, sys
sys.path.insert(0, sys.argv[1])
from camou_manager import ApiError, CamouManager
cm = CamouManager()
out = {"url": cm.url, "status": cm.status()["app"]["name"]}
p = cm.create_profile(name="SDK Py", engine="camouwolf", tags=["py"])
out["created"] = [p["name"], p["engine"]]
out["find"] = cm.find("SDK Py")["id"] == p["id"]
out["list"] = [x["name"] for x in cm.profiles(tag="py")]
class _Browser:
    def __init__(self, ws): self.ws = ws; self.contexts = ["ctx"]
class _Type:
    def __init__(self, name): self.name = name
    def connect(self, ws):
        print("CONNECT " + self.name + " " + ws, flush=True)
        sys.stdin.readline()
        return _Browser(ws)
class _PW:
    firefox = _Type("firefox"); chromium = _Type("chromium")
browser, context = cm.connect(_PW(), p["id"], headless=True)
out["context"] = context
out["running"] = any(r["id"] == p["id"] for r in cm.running())
out["stopped"] = cm.stop(p["id"])["stopped"]
run = cm.run_recipe("Prices", profiles=["SDK Py"], headless=True, output_table="SDK py out", step_delay_min=0, step_delay_max=20)
out["run"] = [run["state"], run["ok"], run["rows"]]
out["rows"] = [r["fruit"] for r in cm.table_rows("SDK py out")]
try:
    cm.profile("nope")
except ApiError as e:
    out["err"] = [e.status, e.code]
cm.delete_table("SDK py out")
# A run reports done a moment before the profile it opened is closed (see the
# recipes tests): wait for that here, this test is about the SDK.
import time
for _ in range(240):
    v = cm.profile(p["id"])
    if not v["running"] and not v.get("busy"):
        break
    time.sleep(0.25)
cm.delete_profile(p["id"], permanent=True)
print(json.dumps(out), flush=True)
`,
    );
    let title = null;
    const r = await A.runAsync("python3", ["-I", path.join(dir, "use.py"), dir], {
      // The other way to find the app: its address and token in the environment.
      env: { ...env, CAMOU_API_URL: `http://127.0.0.1:${app.apiPort}`, CAMOU_API_TOKEN: app.apiToken },
      timeoutMs: 400_000,
      onLine: async (line) => {
        const m = /^CONNECT chromium (ws:\S+)$/.exec(line);
        if (!m) return undefined;
        const b = await playwright.chromium.connect(m[1], { timeout: 60_000 });
        try {
          const page = b.contexts()[0].pages()[0] ?? (await b.contexts()[0].newPage());
          await page.goto(`${web.url}/form`);
          title = await page.title();
        } finally {
          await b.close();
        }
        return "go\n";
      },
    });
    assert.equal(r.code, 0, `the script exits 0:\n${r.stdout}\n${r.stderr}`);
    assert.equal(title, "Sign up", "the endpoint cm.connect() got drives the Camouwolf profile");
    const out = JSON.parse(r.stdout.trim().split("\n").at(-1));
    assert.deepEqual(out, {
      url: `http://127.0.0.1:${app.apiPort}`,
      status: "Camou Manager",
      created: ["SDK Py", "camouwolf"],
      find: true,
      list: ["SDK Py"],
      context: "ctx",
      running: true,
      stopped: true,
      run: ["done", 1, 3],
      rows: ["Apple", "Banana", "Cherry"],
      err: [404, "not_found"],
    });
  });
});
