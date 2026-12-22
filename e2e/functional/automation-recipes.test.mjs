// PLAN group I (78-79): recipes (form filling, extraction into data tables,
// several profiles at once, data rows, errors, cancel), recording while
// Playwright drives the browser and replaying it on both engines, data tables
// (edit, export, import) and schedules (one-off, cron, every N minutes, run
// now, stop, history, webhook notices) on a sandboxed app with real browsers.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { playwright, webServer } from "./harness.mjs";
import * as A from "./automation-helpers.mjs";

const T = { timeout: 600_000 };

describe("recipes, recording, data tables and schedules (PLAN 78-79)", { timeout: 3_600_000 }, () => {
  let app;
  let web;
  let hook;
  let cat;
  let wolf;
  let signup;
  let quick;
  let long;
  let interval;
  let intervalSavedAt;
  let cronTask;
  let cronRunsWhenOff;
  const P = {}; // more profiles, one per schedule so runs never share one

  const api = async (method, route, body) => {
    const r = await A.raw(app, method, route, { body });
    assert.ok(r.status >= 200 && r.status < 300, `${method} ${route}: ${r.status} ${r.text.slice(0, 400)}`);
    return r.json;
  };
  const running = async (id) => (await app.profile(id)).running;
  /**
   * Wait until a profile is fully closed (not running, not busy). A run (or a
   * recording) reports its end a moment before the profile it closes is down;
   * the test "the next run on the same profile works at once" shows that bug,
   * the other tests wait it out here.
   */
  const settle = (...ids) =>
    A.waitUntil(async () => {
      for (const id of ids) {
        const v = (await A.raw(app, "GET", `/api/v1/profiles/${id}`)).json;
        if (!v || v.running || v.busy) return false;
      }
      return true;
    }, `profiles ${ids} to be fully closed`, 90_000);
  const makeProfile = async (name, engine) => (await api("POST", "/api/v1/profiles", { name, engine })).items[0];
  /** Start a run as the window does and wait for its end. */
  const run = async (request, timeoutMs = 300_000) => {
    const id = await app.invoke("recipe_run", { request: { stepDelayMin: 0, stepDelayMax: 30, ...request } });
    return waitRun(id, timeoutMs);
  };
  const waitRun = async (id, timeoutMs = 300_000) => {
    let r;
    await A.waitUntil(async () => (r = await app.invoke("run_get", { id })).state !== "running", `run ${id} to end`, timeoutMs, 500);
    return r;
  };
  const rows = async (table) => (await A.raw(app, "GET", `/api/v1/tables/${encodeURIComponent(table)}/rows?limit=1000`)).json?.rows ?? [];
  const submits = () => web.requests.filter((r) => r.url === "/submit").map((r) => r.body);
  const runsOfTask = (taskId) => app.invoke("runs_list", { limit: 300, recipeId: null }).then((l) => l.filter((r) => r.taskId === taskId));

  before(async () => {
    web = await webServer(A.formRoutes());
    const okJson = (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    };
    hook = await webServer({ "/hook": okJson, "/fail": okJson });
    app = await A.startAutomationApp({ name: "automation-recipes", settings: { language: "en" } });
    cat = await makeProfile("Cat One", "camoucat");
    wolf = await makeProfile("Wolf One", "camouwolf");
    for (const n of ["Sched Once", "Sched Cron", "Sched Interval", "Sched Manual"]) P[n] = await makeProfile(n, "camoucat");
    const W = web.url;
    signup = await app.invoke("recipe_save", {
      recipe: {
        name: "Sign up form",
        description: "fills the local form",
        variables: [{ name: "email", value: "default@x.test" }, { name: "plan", value: "pro" }, { name: "pw", value: "hunter2", secret: true }],
        steps: [
          { action: "navigate", url: `${W}/form` },
          { action: "fill", selector: "#email", value: "{{email}}" },
          { action: "type", selector: "#name", value: "{{profile.name}}", delayMs: 10 },
          { action: "select", selector: "#plan", values: ["{{plan}}"] },
          { action: "check", selector: "#agree" },
          { action: "click", selector: "button[type=submit]" },
          { action: "waitFor", selector: "#done" },
          { action: "assertText", selector: "#done", text: "Thanks" },
          { action: "extract", fields: [{ name: "email", selector: "#r-email" }, { name: "plan", selector: "#r-plan" }, { name: "agreed", selector: "#r-agree" }] },
          { action: "navigate", url: `${W}/items` },
          { action: "extract", selector: "li.item", multiple: true, table: "Prices", fields: [{ name: "fruit", selector: ".n" }, { name: "price", selector: ".p" }] },
          { action: "screenshot", name: "items" },
        ],
      },
    });
    quick = await app.invoke("recipe_save", {
      recipe: { name: "Quick items", steps: [{ action: "navigate", url: `${W}/items` }, { action: "extract", fields: [{ name: "heading", selector: "h1" }] }] },
    });
    long = await app.invoke("recipe_save", { recipe: { name: "Long wait", steps: [{ action: "navigate", url: `${W}/items` }, { action: "wait", ms: 120000 }] } });
    // Every 5 minutes (the shortest period): saved first, checked last.
    interval = await app.invoke("task_save", {
      task: { name: "Every 5 minutes", kind: "recipe", run: { recipeId: quick.id, profileIds: [P["Sched Interval"].id], headless: true, outputTable: "Interval out" }, schedule: { kind: "interval", everyMinutes: 5 } },
    });
    intervalSavedAt = Date.now();
  }, { timeout: 1_200_000 }); // waits for a free app slot too

  after(async () => {
    await app?.stop();
    await A.closeServers(web, hook);
  });

  test("a recipe fills a local form with variables, extracts into two tables and takes a screenshot (Camoucat)", T, async () => {
    const before = submits().length;
    const r = await run({ recipeId: signup.id, profileIds: [cat.id], vars: { email: "cat@x.test" } });
    assert.equal(r.state, "done", `the run: ${JSON.stringify(r).slice(0, 800)}`);
    assert.equal(r.ok, 1, `one profile ok: ${JSON.stringify(r.profiles)}`);
    assert.equal(r.failed, 0);
    assert.equal(r.rows, 4, "1 row from the form + 3 prices");
    assert.deepEqual([...r.tables].sort(), ["Prices", "Sign up form"]);
    assert.deepEqual(submits().slice(before), ["email=cat%40x.test&name=Cat+One&plan=pro&agree=on"], "the form got the variable, the profile's name and the default plan");
    const form = await rows("Sign up form");
    assert.deepEqual(
      form.map((x) => [x.email, x.plan, x.agreed, x._profile, x._run]),
      [["cat@x.test", "pro", "yes", "Cat One", r.id]],
    );
    const prices = await rows("Prices");
    assert.deepEqual(prices.map((x) => [x.fruit, x.price, x._profile]), [["Apple", "3", "Cat One"], ["Banana", "5", "Cat One"], ["Cherry", "8", "Cat One"]]);
    const shots = [];
    const walk = (d) => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        if (f.isDirectory()) walk(path.join(d, f.name));
        else if (f.name.endsWith(".png")) shots.push(path.join(d, f.name));
      }
    };
    walk(path.join(app.data, "runs", r.id));
    assert.equal(shots.length, 1, `one screenshot under data/runs/${r.id}: ${shots}`);
    assert.deepEqual([...fs.readFileSync(shots[0]).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "a PNG");
    await settle(cat.id); // the run closes the profile it opened (a moment after "done": see below)
  });

  test("a recipe runs on two profiles at once, one data row each (byProfile); an open profile stays open", T, async () => {
    await settle(cat.id, wolf.id);
    await api("POST", "/api/v1/tables/Accounts/rows", {
      rows: [
        { profile: "Cat One", email: "one@acc.test", plan: "team" },
        { profile: "Wolf One", email: "wolf@acc.test", plan: "free" },
      ],
    });
    await api("POST", `/api/v1/profiles/${wolf.id}/start`, { url: `${web.url}/items` });
    const before = submits().length;
    const r = await run({ recipeId: signup.id, profileIds: [cat.id, wolf.id], dataTable: "Accounts", dataMode: "byProfile", concurrency: 2, outputTable: "Multi out" });
    assert.equal(r.state, "done", JSON.stringify(r).slice(0, 800));
    assert.equal(r.ok, 2, `both profiles: ${JSON.stringify(r.profiles)}`);
    assert.equal(r.rows, 8);
    const out = (await rows("Multi out")).map((x) => [x._profile, x.email, x.plan]).sort();
    assert.deepEqual(out, [["Cat One", "one@acc.test", "team"], ["Wolf One", "wolf@acc.test", "free"]], "each profile used its own row");
    assert.deepEqual(
      submits().slice(before).sort(),
      ["email=one%40acc.test&name=Cat+One&plan=team&agree=on", "email=wolf%40acc.test&name=Wolf+One&plan=free&agree=on"],
    );
    assert.equal(await running(wolf.id), true, "Wolf One, open before, stays open");
    await settle(cat.id); // Cat One, opened by the run, is closed
    await api("POST", `/api/v1/profiles/${wolf.id}/stop`);
  });

  test("eachRow: one profile goes through every row of the data table", T, async () => {
    await settle(cat.id, wolf.id);
    await api("POST", "/api/v1/tables/Two%20rows/rows", { rows: [{ email: "r1@x.test", plan: "free" }, { email: "r2@x.test", plan: "team" }] });
    const before = submits().length;
    const r = await run({ recipeId: signup.id, profileIds: [cat.id], dataTable: "Two rows", dataMode: "eachRow", outputTable: "Each out", headless: true });
    assert.equal(r.state, "done", JSON.stringify(r).slice(0, 800));
    assert.equal(r.failed, 0, JSON.stringify(r.profiles));
    assert.deepEqual((await rows("Each out")).map((x) => [x.email, x.plan]), [["r1@x.test", "free"], ["r2@x.test", "team"]]);
    assert.deepEqual(submits().slice(before), ["email=r1%40x.test&name=Cat+One&plan=free&agree=on", "email=r2%40x.test&name=Cat+One&plan=team&agree=on"]);
  });

  test("a failing step says which step and why; a missing variable too", T, async () => {
    await settle(cat.id);
    const broken = await app.invoke("recipe_save", { recipe: { name: "Broken", steps: [{ action: "navigate", url: "{{site}}" }] } });
    let r = await run({ recipeId: broken.id, profileIds: [cat.id], headless: true });
    assert.equal(r.failed, 1);
    assert.match(r.profiles[0].error ?? "", /step 1: unknown variable \{\{site\}\}/, `the error: ${r.profiles[0].error}`);
    await settle(cat.id);
    const missing = await app.invoke("recipe_save", {
      recipe: { name: "Missing element", steps: [{ action: "navigate", url: `${web.url}/items` }, { action: "click", selector: "#nope" }] },
    });
    r = await run({ recipeId: missing.id, profileIds: [cat.id], headless: true, stepTimeoutMs: 3000 });
    assert.equal(r.failed, 1);
    assert.match(r.profiles[0].error ?? "", /step 2/, `the error names the step: ${r.profiles[0].error}`);
    await settle(cat.id); // closed after a failed run too
  });

  test("a run reports done only once the profiles it opened are closed (so the next step on them works)", T, async () => {
    // A script runs a recipe, waits for "done", then deletes the profile or runs the next recipe on it.
    const p = await makeProfile("Run then next", "camouwolf");
    const started = await api("POST", `/api/v1/recipes/${quick.id}/run`, { profiles: [p.id], headless: true, stepDelayMin: 0, stepDelayMax: 30 });
    let r;
    const end = Date.now() + 300_000;
    while (Date.now() < end) {
      r = (await A.raw(app, "GET", `/api/v1/runs/${started.id}`)).json;
      if (r.state !== "running") break;
      await A.sleep(10); // poll closely: the moment "done" shows is what a script sees
    }
    const atDone = (await A.raw(app, "GET", `/api/v1/profiles/${p.id}`)).json;
    const del = await A.raw(app, "DELETE", `/api/v1/profiles/${p.id}`);
    assert.equal(r.state, "done", JSON.stringify(r).slice(0, 500));
    assert.equal(r.ok, 1, JSON.stringify(r.profiles));
    await settle(p.id);
    // The profile's own history says when it was closed.
    const histFile = path.join(app.data, "profiles", p.id, "history.jsonl");
    const hist = fs.readFileSync(histFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const closed = hist.findLast((e) => e.kind === "closed");
    assert.ok(closed, `a "closed" entry in ${histFile}: ${JSON.stringify(hist.map((e) => e.kind))}`);
    const late = Date.parse(closed.at) - Date.parse(r.finishedAt);
    assert.ok(
      late <= 0 && !atDone.running && !atDone.busy && del.status < 300,
      `BUG: the run reported "done" at ${r.finishedAt} while the profile it opened was not closed yet (its history logs "closed" at ${closed.at}, ${late} ms later); ` +
        `when "done" showed, the profile was running=${atDone.running} busy=${atDone.busy} ${JSON.stringify(atDone.run)} and a DELETE got ${del.status} ${del.text}. ` +
        "runs.rs closes the profiles it opened with launcher::close(), which returns before the profile is down (data sealed, run state cleared); recipe_record_stop and POST /stop-all do the same",
    );
  });

  test("a long run is cancelled: every profile stops and closes", T, async () => {
    await settle(cat.id, P["Sched Manual"].id);
    const id = await app.invoke("recipe_run", { request: { recipeId: long.id, profileIds: [cat.id, P["Sched Manual"].id], headless: true, concurrency: 2 } });
    await A.waitUntil(async () => (await app.invoke("run_get", { id })).profiles.every((p) => p.state === "running"), "both profiles to be in the run", 120_000);
    const t0 = Date.now();
    await app.invoke("run_cancel", { id });
    const r = await waitRun(id, 60_000);
    assert.equal(r.state, "cancelled", JSON.stringify(r).slice(0, 600));
    assert.ok(Date.now() - t0 < 30_000, "cancelled well before the 2-minute wait");
    assert.ok(r.profiles.every((p) => p.cancelled), JSON.stringify(r.profiles));
    await A.waitUntil(async () => !(await running(cat.id)) && !(await running(P["Sched Manual"].id)), "both profiles to close", 60_000);
  });

  test("recording on Camoucat while Playwright drives it; the steps replay on both engines", T, async () => {
    await settle(cat.id, wolf.id);
    const rs = await app.invoke("recipe_record_start", { profileId: cat.id, url: `${web.url}/form` });
    assert.equal(rs.openedHere, true, "the profile was opened for the recording");
    assert.deepEqual(await app.invoke("recipe_recording"), [cat.id], "it is recording");
    const a = await api("GET", `/api/v1/profiles/${cat.id}/automation`);
    const b = await playwright.firefox.connect(a.playwright.wsEndpoint, { timeout: 60_000 });
    try {
      let page;
      await A.waitUntil(() => (page = b.contexts()[0].pages().find((p) => p.url().endsWith("/form"))), "the form page", 30_000);
      await page.getByLabel("Email").fill("rec@x.test");
      await page.getByLabel("Full name").fill("Recorded Name");
      await page.getByLabel("Plan").selectOption("team");
      await page.getByLabel("I agree").check();
      await page.getByRole("button", { name: "Send" }).click();
      await page.locator("#done").waitFor();
      await A.sleep(1000); // the recorder hears the last click over its page binding; nothing to wait on from here
    } finally {
      await b.close();
    }
    const stop = await app.invoke("recipe_record_stop", { profileId: cat.id });
    assert.equal(stop.closed, true, "a profile opened for the recording is closed after it");
    assert.equal(stop.restartAdvised, false);
    assert.deepEqual(await app.invoke("recipe_recording"), []);
    const brief = stop.steps.map((s) => [s.action, s.value ?? s.values ?? s.url ?? null]);
    assert.deepEqual(
      brief,
      [["navigate", `${web.url}/form`], ["fill", "rec@x.test"], ["fill", "Recorded Name"], ["select", ["team"]], ["check", null], ["click", null]],
      `the recorded steps: ${JSON.stringify(stop.steps)}`,
    );
    const recorded = await app.invoke("recipe_save", {
      recipe: { name: "Recorded", steps: [...stop.steps, { action: "waitFor", selector: "#done" }, { action: "extract", fields: [{ name: "email", selector: "#r-email" }, { name: "plan", selector: "#r-plan" }] }] },
    });
    await settle(cat.id);
    const before = submits().length;
    const r = await run({ recipeId: recorded.id, profileIds: [cat.id, wolf.id], concurrency: 2, headless: true });
    assert.equal(r.ok, 2, `the replay works on both engines: ${JSON.stringify(r.profiles)}`);
    assert.deepEqual((await rows("Recorded")).map((x) => [x._profile, x.email, x.plan]).sort(), [["Cat One", "rec@x.test", "team"], ["Wolf One", "rec@x.test", "team"]]);
    assert.deepEqual(submits().slice(before), Array(2).fill("email=rec%40x.test&name=Recorded+Name&plan=team&agree=on"));
  });

  test("recording on an open Camouwolf profile records tabs, keeps the profile open and advises a restart", T, async () => {
    await settle(wolf.id);
    await api("POST", `/api/v1/profiles/${wolf.id}/start`, { url: `${web.url}/items` });
    const rs = await app.invoke("recipe_record_start", { profileId: wolf.id, url: `${web.url}/items` });
    assert.equal(rs.openedHere, false);
    assert.equal(rs.engine, "camouwolf");
    const a = await api("GET", `/api/v1/profiles/${wolf.id}/automation`);
    const b = await playwright.chromium.connect(a.playwright.wsEndpoint, { timeout: 60_000 });
    try {
      const ctx = b.contexts()[0];
      let items;
      await A.waitUntil(() => (items = ctx.pages().find((p) => p.url().endsWith("/items"))), "the items page", 30_000);
      const second = await ctx.newPage();
      await second.goto(`${web.url}/form`);
      await second.getByLabel("Email").fill("tab2@x.test");
      await items.bringToFront();
      await items.getByText("Banana").click();
      await A.sleep(1000); // see above
    } finally {
      await b.close();
    }
    const stop = await app.invoke("recipe_record_stop", { profileId: wolf.id });
    assert.deepEqual(
      stop.steps.map((s) => s.action),
      ["navigate", "newTab", "navigate", "fill", "switchTab", "click"],
      `the recorded steps: ${JSON.stringify(stop.steps)}`,
    );
    assert.equal(stop.steps.find((s) => s.action === "fill").value, "tab2@x.test");
    assert.equal(stop.closed, false, "a profile that was open stays open");
    assert.equal(stop.restartAdvised, true, "the recorder stays in its pages: a restart is advised");
    assert.equal(await running(wolf.id), true);
    await api("POST", `/api/v1/profiles/${wolf.id}/stop`);
  });

  test("data tables: create, edit cells and rows, columns, rename, export CSV/JSON/JSONL, import CSV, clear, delete", T, async () => {
    const dir = A.scratch(app, "tables");
    const t = await app.invoke("table_create", { name: "Contacts", columns: ["name", "email"] });
    await app.invoke("table_add_row", { key: t.id });
    await app.invoke("table_set_cell", { key: t.id, position: 0, column: "name", value: 'Ann, "the" first' });
    await app.invoke("table_set_cell", { key: t.id, position: 0, column: "email", value: "ann@x.test" });
    await api("POST", "/api/v1/tables/Contacts/rows", { rows: [{ name: "Bob", email: "bob@x.test", city: "Hà Nội" }, { name: "Cid\nnewline", email: "cid@x.test" }] });
    const page = await app.invoke("table_rows", { key: t.id, offset: 1, limit: 1, search: "" });
    assert.equal(page.total, 3);
    assert.deepEqual(page.rows, [[1, { name: "Bob", email: "bob@x.test", city: "Hà Nội" }]], "offset and limit");
    assert.deepEqual(page.table.columns, ["name", "email", "city"], "a new key adds a column");
    const found = await app.invoke("table_rows", { key: t.id, offset: 0, limit: 50, search: "hà nội" });
    assert.equal(found.total, 1, "search");

    const n = {};
    for (const f of ["csv", "json", "jsonl"]) n[f] = await app.invoke("table_export", { key: t.id, path: path.join(dir, `c.${f}`), format: f });
    assert.deepEqual(n, { csv: 3, json: 3, jsonl: 3 });
    assert.equal(
      fs.readFileSync(path.join(dir, "c.csv"), "utf8"),
      '\uFEFFname,email,city\r\n"Ann, ""the"" first",ann@x.test,\r\nBob,bob@x.test,Hà Nội\r\n"Cid\nnewline",cid@x.test,\r\n',
      "CSV: BOM for Excel, CRLF, quotes where needed",
    );
    assert.deepEqual(A.readJson(path.join(dir, "c.json")), [
      { name: 'Ann, "the" first', email: "ann@x.test" },
      { name: "Bob", email: "bob@x.test", city: "Hà Nội" },
      { name: "Cid\nnewline", email: "cid@x.test" },
    ]);
    const jl = fs.readFileSync(path.join(dir, "c.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(jl.length, 3);
    assert.equal(jl[2].name, "Cid\nnewline");

    const imp = await app.invoke("table_import_csv", { path: path.join(dir, "c.csv"), name: "Contacts copy" });
    assert.deepEqual(imp.columns, ["name", "email", "city"], "the header row, without the BOM");
    const back = await app.invoke("table_rows", { key: imp.id, offset: 0, limit: 10, search: "" });
    assert.deepEqual(back.rows.map(([, r]) => [r.name, r.email, r.city]), [['Ann, "the" first', "ann@x.test", ""], ["Bob", "bob@x.test", "Hà Nội"], ["Cid\nnewline", "cid@x.test", ""]], "CSV round trip");
    fs.writeFileSync(path.join(dir, "semi.csv"), "a;b\n1;2\n3;4\n");
    const semi = await app.invoke("table_import_csv", { path: path.join(dir, "semi.csv"), name: "Semi" });
    assert.deepEqual([semi.columns, semi.rows], [["a", "b"], 2], "semicolons are found by themselves");

    const cols = await app.invoke("table_set_columns", { key: t.id, columns: ["email", "name", "city", "phone"] });
    assert.deepEqual(cols.columns, ["email", "name", "city", "phone"]);
    const del = await app.invoke("table_delete_rows", { key: t.id, positions: [1] });
    assert.equal(del.rows, 2);
    assert.deepEqual((await app.invoke("table_rows", { key: t.id, offset: 0, limit: 10, search: "" })).rows.map(([, r]) => r.email), ["ann@x.test", "cid@x.test"]);
    const ren = await app.invoke("table_rename", { key: t.id, name: "Contacts 2" });
    assert.equal(ren.name, "Contacts 2");
    assert.equal((await app.invoke("table_clear", { key: imp.id })).rows, 0);
    await app.invoke("table_delete", { key: semi.id });
    const names = (await app.invoke("tables_list")).map((x) => x.name);
    assert.ok(names.includes("Contacts 2") && names.includes("Contacts copy") && !names.includes("Semi") && !names.includes("Contacts"), `tables: ${names}`);
  });

  test("a one-off schedule half a minute ahead runs once at its time, keeps its history, turns itself off and posts the webhook", T, async () => {
    const at = new Date(Date.now() + 30_000);
    const t = await app.invoke("task_save", {
      task: {
        name: "Once soon",
        kind: "recipe",
        run: { recipeId: quick.id, profileIds: [P["Sched Once"].id], headless: true, outputTable: "Once out" },
        schedule: { kind: "once", onceAt: at.toISOString() },
        notify: { kind: "webhook", url: `${hook.url}/hook`, when: "always" },
      },
    });
    assert.equal(Date.parse(t.nextRunAt), at.getTime(), "the next run is the chosen time");
    let notice;
    await A.waitUntil(() => (notice = hook.requests.find((r) => r.url === "/hook")), "the webhook notice", 180_000, 1000);
    const body = JSON.parse(notice.body);
    const after = (await app.invoke("tasks_list")).tasks.find((x) => x.id === t.id);
    const ranAt = Date.parse(after.lastRunAt);
    assert.ok(ranAt >= at.getTime(), `not before its time (${after.lastRunAt} vs ${at.toISOString()})`);
    assert.ok(ranAt - at.getTime() < 60_000, `within the scheduler's tick (${(ranAt - at.getTime()) / 1000} s late)`);
    assert.equal(after.enabled, false, "a one-off task turns itself off");
    assert.equal(after.nextRunAt, null);
    assert.equal(after.last.state, "done");
    assert.deepEqual(
      { ...body, runId: undefined, finishedAt: undefined },
      { source: "camou-manager", task: "Once soon", kind: "recipe", ok: true, state: "done", summary: "done · 1 ok, 0 failed, 1 rows of data", text: "", runId: undefined, finishedAt: undefined },
    );
    assert.equal(body.runId, after.last.runId);
    assert.equal(notice.headers["content-type"]?.split(";")[0], "application/json");
    const runs = await runsOfTask(t.id);
    assert.equal(runs.length, 1, "it ran once");
    assert.equal(runs[0].source, "schedule");
    assert.equal(runs[0].taskName, "Once soon");
    assert.deepEqual((await rows("Once out")).map((x) => x.heading), ["Price list"]);
  });

  test("a cron schedule (every minute) runs again and again; turned off, it has no next run", T, async () => {
    cronTask = await app.invoke("task_save", {
      task: { name: "Each minute", kind: "recipe", run: { recipeId: quick.id, profileIds: [P["Sched Cron"].id], headless: true }, schedule: { kind: "cron", cron: "* * * * *" } },
    });
    const next = new Date(cronTask.nextRunAt);
    assert.equal(next.getUTCSeconds(), 0, "on a minute");
    assert.ok(next.getTime() - Date.now() <= 60_000, "within a minute");
    let runs = [];
    await A.waitUntil(async () => (runs = (await runsOfTask(cronTask.id)).filter((r) => r.state === "done")).length >= 2, "two runs of the cron task", 240_000, 2000);
    const minutes = new Set(runs.map((r) => Math.floor(Date.parse(r.startedAt) / 60_000)));
    assert.ok(minutes.size >= 2, `the runs are in different minutes: ${runs.map((r) => r.startedAt)}`);
    await app.invoke("task_set_enabled", { id: cronTask.id, enabled: false });
    const off = (await app.invoke("tasks_list")).tasks.find((x) => x.id === cronTask.id);
    assert.equal(off.enabled, false);
    assert.equal(off.nextRunAt, null);
    await A.waitUntil(async () => !(await app.invoke("tasks_list")).tasks.find((x) => x.id === cronTask.id).runningRun, "a run that was going to end", 120_000);
    cronRunsWhenOff = (await runsOfTask(cronTask.id)).length;
    const preview = await app.invoke("cron_preview", { line: "*/15 * * * *" });
    assert.equal(preview.ok, true);
    assert.ok(preview.times.every((x) => [0, 15, 30, 45].includes(new Date(x).getUTCMinutes())), `cron preview: ${preview.times}`);
    const bad = await app.invoke("cron_preview", { line: "61 * * * *" });
    assert.deepEqual(bad, { ok: false, error: "minute 61 is out of range 0-59" });
  });

  test("Run now and Stop on a task; a failure-only notice comes for the stopped run and not for a good one", T, async () => {
    await settle(P["Sched Manual"].id);
    const notify = { kind: "webhook", url: `${hook.url}/fail`, when: "failure" };
    const good = await app.invoke("task_save", {
      task: { name: "Good task", kind: "recipe", run: { recipeId: quick.id, profileIds: [P["Sched Manual"].id], headless: true }, schedule: { kind: "manual" }, notify },
    });
    assert.equal(good.nextRunAt, null, "a manual task has no next run");
    const g = await waitRun(await app.invoke("task_run", { id: good.id }));
    assert.equal(g.state, "done");
    assert.equal(g.source, "manual");
    await settle(P["Sched Manual"].id);
    const bad = await app.invoke("task_save", {
      task: { name: "Long task", kind: "recipe", run: { recipeId: long.id, profileIds: [P["Sched Manual"].id], headless: true }, schedule: { kind: "manual" }, notify },
    });
    const id = await app.invoke("task_run", { id: bad.id });
    await A.waitUntil(async () => (await app.invoke("run_get", { id })).profiles.every((p) => p.state === "running"), "the long task to be going", 120_000);
    const busy = await app.invoke("task_run", { id: bad.id }).then(
      () => "started again",
      (e) => e.message,
    );
    assert.match(busy, /already running/, "a running task does not start twice");
    await app.invoke("task_stop", { id: bad.id });
    const r = await waitRun(id, 60_000);
    assert.equal(r.state, "cancelled");
    await A.waitUntil(() => hook.requests.some((x) => x.url === "/fail"), "the failure notice", 60_000);
    const fails = hook.requests.filter((x) => x.url === "/fail").map((x) => JSON.parse(x.body));
    // The good run ended before the long one started, so its notice would be here already.
    assert.deepEqual(fails.map((x) => [x.task, x.ok, x.state]), [["Long task", false, "cancelled"]]);
  });

  test("the run history keeps every run with its source; filters by recipe", T, async () => {
    const all = await app.invoke("runs_list", { limit: 300, recipeId: null });
    const sources = new Set(all.map((r) => r.source));
    for (const s of ["manual", "schedule"]) assert.ok(sources.has(s), `a run from "${s}" in ${[...sources]}`);
    const ofSignup = await app.invoke("runs_list", { limit: 300, recipeId: signup.id });
    assert.ok(ofSignup.length >= 3 && ofSignup.every((r) => r.recipeId === signup.id), "filtered by recipe");
    const viaApi = (await api("GET", `/api/v1/runs?recipe=${encodeURIComponent("Sign up form")}&limit=300`)).items;
    assert.deepEqual(viaApi.map((r) => r.id), ofSignup.map((r) => r.id), "the API gives the same history");
    const kept = new Set(fs.readFileSync(path.join(app.data, "recipe-runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).id));
    const finished = all.filter((r) => r.state !== "running");
    assert.ok(finished.length >= 10, `the runs of this file: ${finished.length}`);
    assert.deepEqual(finished.filter((r) => !kept.has(r.id)).map((r) => r.id), [], "every finished run is kept in recipe-runs.jsonl");
  });

  test("an every-5-minutes schedule runs after 5 minutes; the turned-off cron task stayed quiet", T, async () => {
    assert.equal(interval.schedule.everyMinutes, 5);
    const due = intervalSavedAt + 5 * 60_000;
    assert.ok(Math.abs(Date.parse(interval.nextRunAt) - due) < 5_000, `next run 5 minutes after saving: ${interval.nextRunAt}`);
    let runs = [];
    await A.waitUntil(async () => (runs = await runsOfTask(interval.id)).some((r) => r.state === "done"), "the interval task's first run", Math.max(0, due - Date.now()) + 120_000, 5000);
    const first = Date.parse(runs.at(-1).startedAt);
    assert.ok(first >= due - 1000, `not before 5 minutes (${(first - intervalSavedAt) / 1000} s after saving)`);
    const t = (await app.invoke("tasks_list")).tasks.find((x) => x.id === interval.id);
    assert.ok(Date.parse(t.nextRunAt) - Date.parse(t.lastRunAt) >= 5 * 60_000 - 1000, "the next run is 5 minutes later again");
    assert.deepEqual((await rows("Interval out")).map((x) => x.heading), ["Price list"]);
    assert.equal((await runsOfTask(cronTask.id)).length, cronRunsWhenOff, "the cron task did not run after it was turned off");
  });
});
