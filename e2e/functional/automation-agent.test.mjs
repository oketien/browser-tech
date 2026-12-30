// PLAN group I (80-81): MCP over HTTP (POST /mcp) and over stdio (the app's
// binary with --mcp), with real browsers behind the tools; and the built-in
// AI agent talking to a local fake OpenAI-compatible server (never a real
// provider): chats that call tools, profile scope, step limit, errors, Stop,
// agent tasks on a schedule, Slack and webhook notices, and the chat page.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { webServer } from "./harness.mjs";
import * as A from "./automation-helpers.mjs";

const T = { timeout: 600_000 };
const TOOLS = [
  "list_profiles", "create_profiles", "start_profile", "stop_profile", "browser_tabs", "browser_navigate", "browser_snapshot", "browser_click",
  "browser_type", "browser_select_option", "browser_hover", "browser_press_key", "browser_scroll", "browser_wait", "browser_screenshot",
  "browser_get_text", "request_takeover", "list_recipes", "run_recipe", "get_run", "list_tables", "read_table", "save_rows",
];
// The app's own agent can also ask its user (MCP clients ask in their own chat).
const AGENT_TOOLS = [...TOOLS, "ask_user"];
const KEY = "sk-test-not-a-real-key-1234";

describe("MCP and the built-in AI agent (PLAN 80-81)", { timeout: 3_600_000 }, () => {
  let app;
  let web;
  let hook;
  let fake;
  let cat;
  let wolf;
  let agentTask;
  let desktop; // the Claude Desktop entry shown on the API page

  const api = async (method, route, body) => {
    const r = await A.raw(app, method, route, { body });
    assert.ok(r.status >= 200 && r.status < 300, `${method} ${route}: ${r.status} ${r.text.slice(0, 400)}`);
    return r.json;
  };
  const running = async (id) => (await app.profile(id)).running;
  const tool = async (name, args) => {
    const r = await A.mcpTool(app, name, args);
    return { error: r.isError === true, text: A.toolText(r), content: r.content };
  };
  const okTool = async (name, args) => {
    const r = await tool(name, args);
    assert.equal(r.error, false, `${name}: ${r.text}`);
    return r.text;
  };
  const chatDone = async (id, timeoutMs = 180_000) => {
    await A.waitUntil(async () => (await app.invoke("agent_chat_get", { id })).state !== "running", `agent chat ${id} to finish`, timeoutMs, 250);
    return app.invoke("agent_chat_get", { id });
  };
  const newChat = async (text, profiles = null) => {
    const c = await app.invoke("agent_chat_new", { title: null, profiles });
    await app.invoke("agent_send", { id: c.id, text });
    return c.id;
  };

  before(async () => {
    web = await webServer(A.formRoutes());
    hook = await webServer({
      "/slack": (req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
      },
      "/hook": (req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      },
    });
    // The model: scripted by the first word of the user's message; the
    // default reads the prices on the items page and saves them.
    fake = await A.fakeOpenAi((body) => {
      const msgs = body.messages ?? [];
      const lastUser = msgs.map((m) => m.role).lastIndexOf("user");
      const user = String(msgs[lastUser]?.content ?? "");
      const turn = msgs.slice(lastUser + 1).filter((m) => m.role === "tool");
      const n = turn.length;
      const table = /in the table "([^"]+)"/.exec(String(msgs[0]?.content ?? ""))?.[1] ?? "Agent prices";
      if (user.startsWith("SLOW")) return { delayMs: 15_000, text: "slow answer" };
      if (user.startsWith("LOOP")) return { calls: [{ name: "list_tables", args: {} }] };
      if (user.startsWith("FAIL")) return { status: 500, message: "boom from the fake model" };
      if (user.startsWith("FORBIDDEN")) {
        if (n === 0) return { calls: [{ name: "start_profile", args: { profile: "Cat One" } }, { name: "list_profiles", args: {} }] };
        return { text: `start: ${turn[0].content} | list: ${turn[1].content.replace(/\s+/g, " ")}` };
      }
      if (user.startsWith("WAITTOOL")) {
        if (n === 0) return { calls: [{ name: "browser_wait", args: { profile: "Cat One", seconds: 20 } }] };
        return { text: "waited" };
      }
      if (user.startsWith("UI-CHECK")) {
        if (n === 0) return { calls: [{ name: "list_profiles", args: { search: "Wolf" } }] };
        return { text: `UI-CHECK: I found ${/"total": (\d+)/.exec(turn[0].content)?.[1]} matching profile(s).` };
      }
      if (n === 0) return { calls: [{ name: "list_profiles", args: {} }] };
      if (n === 1) return { calls: [{ name: "start_profile", args: { profile: "Cat One", url: `${web.url}/items`, headless: true } }] };
      if (n === 2) return { calls: [{ name: "browser_get_text", args: { profile: "Cat One" } }] };
      if (n === 3) {
        const rows = [...turn[2].content.matchAll(/(Apple|Banana|Cherry) (\d+)/g)].map((m) => ({ fruit: m[1], price: m[2] }));
        return { calls: [{ name: "save_rows", args: { table, rows } }] };
      }
      if (n === 4) return { calls: [{ name: "stop_profile", args: { profile: "Cat One" } }] };
      return { text: `Saved ${table}.` };
    });
    app = await A.startAutomationApp({ name: "automation-agent", settings: { language: "en" } });
    cat = (await api("POST", "/api/v1/profiles", { name: "Cat One", engine: "camoucat" })).items[0];
    wolf = (await api("POST", "/api/v1/profiles", { name: "Wolf One", engine: "camouwolf" })).items[0];
  }, { timeout: 1_200_000 }); // waits for a free app slot too

  after(async () => {
    await app?.stop();
    await A.closeServers(web, hook, fake);
  });

  /* ------------------------------------------------------------ MCP */

  test("MCP over HTTP: initialize agrees on a protocol version; tools/list has the 23 tools", T, async () => {
    const init = await A.mcp(app, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(init.status, 200, init.text);
    assert.equal(init.json.result.protocolVersion, "2025-06-18", "a version the server knows is kept");
    assert.equal(init.json.result.serverInfo.name, "camou-manager");
    assert.ok(init.json.result.capabilities.tools, "it offers tools");
    const old = await A.mcp(app, "initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(old.json.result.protocolVersion, "2025-11-25", "an unknown version gets the newest");
    const list = await A.mcp(app, "tools/list", {});
    const tools = list.json.result.tools;
    assert.deepEqual(tools.map((t) => t.name), TOOLS);
    for (const t of tools) {
      assert.equal(t.inputSchema?.type, "object", `${t.name} has an input schema`);
      assert.ok(t.description?.length > 10, `${t.name} has a description`);
    }
  });

  test("MCP over HTTP: notifications get 202, batches answer each request, GET is 405, errors are JSON-RPC errors, the token is required", T, async () => {
    const n = await A.raw(app, "POST", "/mcp", { body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    assert.equal(n.status, 202, `a notification: ${n.status} ${n.text}`);
    const batch = await A.raw(app, "POST", "/mcp", {
      body: [{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: "b", method: "tools/list" }],
    });
    assert.deepEqual(batch.json.map((x) => x.id), ["a", "b"], "one answer per request, none for the notification");
    assert.equal((await A.raw(app, "GET", "/mcp")).status, 405, "no server-sent stream");
    const unknown = await A.mcp(app, "no/such/method", {});
    assert.equal(unknown.json.error?.code, -32601, `unknown method: ${unknown.text}`);
    const noTool = await A.mcp(app, "tools/call", { name: "format_disk", arguments: {} });
    assert.ok(noTool.json.error || noTool.json.result?.isError, `an unknown tool is an error: ${noTool.text}`);
    const bad = await tool("browser_click", { profile: "Cat One" });
    assert.equal(bad.error, true);
    assert.match(bad.text, /Invalid input: ref is required/);
    const extra = await tool("list_profiles", { nope: 1 });
    assert.match(extra.text, /unknown field nope/);
    assert.equal((await A.raw(app, "POST", "/mcp", { token: null, body: { jsonrpc: "2.0", id: 1, method: "ping" } })).status, 401, "no token");
  });

  test("MCP tools drive a Camoucat browser: create, start, snapshot refs, type, select, click, read, tabs, screenshot, stop", T, async () => {
    const created = JSON.parse(await okTool("create_profiles", { name: "MCP {n}", count: 2, engine: "camoucat" }));
    assert.deepEqual(created.created.map((x) => x.name), ["MCP 1", "MCP 2"]);
    const start = await okTool("start_profile", { profile: "MCP 1", url: `${web.url}/form`, headless: true });
    assert.match(start, /"MCP 1" is open/);
    assert.match(start, /Page: Sign up/);
    const email = A.refOf(start, "textbox", "Email");
    await okTool("browser_type", { profile: "MCP 1", ref: email, text: "mcp@x.test", snapshot: false });
    await okTool("browser_type", { profile: "MCP 1", ref: A.refOf(start, "textbox", "Full name"), text: "Mcp User", slowly: true, snapshot: false });
    await okTool("browser_select_option", { profile: "MCP 1", ref: A.refOf(start, "combobox", "Plan"), values: ["Team"], snapshot: false });
    await okTool("browser_click", { profile: "MCP 1", ref: A.refOf(start, "checkbox", "I agree"), snapshot: false });
    await okTool("browser_hover", { profile: "MCP 1", ref: A.refOf(start, "button", "Send"), snapshot: false });
    const sent = await okTool("browser_click", { profile: "MCP 1", ref: A.refOf(start, "button", "Send") });
    assert.match(sent, /Thanks Mcp User/, `the click submits the form and shows the next page: ${sent}`);
    assert.equal(web.requests.filter((r) => r.url === "/submit").at(-1)?.body, "email=mcp%40x.test&name=Mcp+User&plan=team&agree=on");
    await okTool("browser_wait", { profile: "MCP 1", text: "Thanks", snapshot: false });
    assert.match(await okTool("browser_get_text", { profile: "MCP 1" }), /mcp@x\.test[\s\S]*team[\s\S]*yes/);
    const stale = await tool("browser_click", { profile: "MCP 1", ref: email, snapshot: false });
    assert.equal(stale.error, true, "an element from the old page");
    assert.match(stale.text, /not on the page any more/);
    await okTool("browser_press_key", { profile: "MCP 1", key: "End", snapshot: false });
    await okTool("browser_scroll", { profile: "MCP 1", direction: "down", snapshot: false });
    assert.match(await okTool("browser_navigate", { profile: "MCP 1", action: "back", snapshot: false }), /Page: Sign up/);
    assert.match(await okTool("browser_tabs", { profile: "MCP 1", action: "new", url: `${web.url}/items` }), /Apple 3/);
    const tabs = JSON.parse(await okTool("browser_tabs", { profile: "MCP 1" })).tabs;
    assert.deepEqual(tabs.map((t) => [t.title, t.current]), [["Sign up", false], ["Items", true]]);
    const shot = await tool("browser_screenshot", { profile: "MCP 1" });
    const img = shot.content.find((c) => c.type === "image");
    const magic = { "image/png": [0x89, 0x50, 0x4e, 0x47], "image/jpeg": [0xff, 0xd8, 0xff] }[img?.mimeType];
    assert.ok(magic, `a PNG or JPEG picture: ${img?.mimeType}`);
    assert.deepEqual([...Buffer.from(img.data, "base64").subarray(0, magic.length)], magic, "the picture's bytes match its type");
    const closed = await tool("browser_snapshot", { profile: "MCP 2" });
    assert.match(closed.text, /is not running: call start_profile first/);
    assert.match((await tool("browser_snapshot", { profile: "Nobody" })).text, /no profile "Nobody"/);
    assert.match(await okTool("stop_profile", { profile: "MCP 1" }), /is closed/);
    const p1 = JSON.parse(await okTool("list_profiles", { search: "MCP 1" })).profiles[0];
    assert.equal(p1.running, false);
  });

  test("MCP tools drive a Camouwolf browser too", T, async () => {
    const start = await okTool("start_profile", { profile: "Wolf One", url: `${web.url}/form`, headless: true });
    await okTool("browser_type", { profile: "Wolf One", ref: A.refOf(start, "textbox", "Email"), text: "wolf@mcp.test", snapshot: false });
    await okTool("browser_select_option", { profile: "Wolf One", ref: A.refOf(start, "combobox", "Plan"), values: ["pro"], snapshot: false });
    const sent = await okTool("browser_click", { profile: "Wolf One", ref: A.refOf(start, "button", "Send") });
    assert.match(sent, /Page: Thanks/);
    assert.equal(web.requests.filter((r) => r.url === "/submit").at(-1)?.body, "email=wolf%40mcp.test&name=&plan=pro");
    const shot = await tool("browser_screenshot", { profile: "Wolf One", full_page: true });
    assert.ok(shot.content.some((c) => c.type === "image"), "a full-page screenshot");
    await okTool("stop_profile", { profile: "Wolf One" });
    assert.equal(await running(wolf.id), false);
  });

  test("MCP recipe and table tools: save rows, read a table, list, run a recipe and read its run", T, async () => {
    assert.match(await okTool("save_rows", { table: "MCP rows", rows: [{ a: "1", b: "x" }, { a: "2", b: "y" }] }), /Saved 2 row\(s\) to the table "MCP rows"/);
    const t = JSON.parse(await okTool("read_table", { table: "MCP rows" }));
    assert.deepEqual([t.columns, t.total, t.rows], [["a", "b"], 2, [{ a: "1", b: "x" }, { a: "2", b: "y" }]]);
    assert.ok(JSON.parse(await okTool("list_tables", {})).tables.some((x) => x.name === "MCP rows"));
    await api("POST", "/api/v1/recipes", {
      name: "Heading",
      steps: [{ action: "navigate", url: `${web.url}/items` }, { action: "extract", fields: [{ name: "heading", selector: "h1" }] }],
    });
    assert.ok(JSON.parse(await okTool("list_recipes", {})).recipes.some((r) => r.name === "Heading"));
    const run = JSON.parse(await okTool("run_recipe", { recipe: "Heading", profiles: ["MCP 2"], wait_seconds: 300 }));
    assert.deepEqual([run.state, run.ok, run.rows], ["done", 1, 1], JSON.stringify(run));
    const again = JSON.parse(await okTool("get_run", { run: run.run }));
    assert.equal(again.state, "done");
  });

  test("the API page's MCP card gives the /mcp address with the token, and the --mcp command for Claude Desktop", T, async () => {
    const s = app.session;
    await A.clickButton(app, "Automation");
    await A.clickButton(app, "API");
    const snippet = () => s.run(`return [...document.querySelectorAll("pre")][0].innerText`);
    await A.clickButton(app, "Claude Code");
    let code = "";
    await A.waitUntil(async () => (code = await snippet()).startsWith("claude mcp add"), "the Claude Code snippet", 15_000);
    assert.ok(code.includes(`--transport http camou-manager http://127.0.0.1:${app.apiPort}/mcp`), `the address: ${code}`);
    assert.ok(!code.includes(app.apiToken), "the token is masked until asked");
    await A.clickButton(app, "VS Code");
    await A.waitUntil(async () => (code = await snippet()).includes('"servers"'), "the VS Code snippet", 15_000);
    assert.equal(JSON.parse(code).servers["camou-manager"].url, `http://127.0.0.1:${app.apiPort}/mcp`);
    await A.clickButton(app, "Claude Desktop");
    await A.waitUntil(async () => (code = await snippet()).includes('"--mcp"'), "the Claude Desktop snippet", 15_000);
    desktop = JSON.parse(code).mcpServers["camou-manager"];
    assert.deepEqual(desktop, { command: app.exe, args: ["--mcp"] }, "the app's own binary as a stdio bridge");
    assert.deepEqual(await app.invoke("mcp_command"), desktop);
  });

  test("MCP over stdio: the app's binary with --mcp finds the running app and answers line by line", T, async () => {
    const cmd = desktop ?? (await app.invoke("mcp_command"));
    const base = { PATH: process.env.PATH, HOME: app.home, XDG_DATA_HOME: path.join(app.home, ".local", "share"), XDG_CONFIG_HOME: path.join(app.home, ".config") };
    const ask = (env) =>
      new Promise((resolve, reject) => {
        const child = spawn(cmd.command, cmd.args, { env, stdio: ["pipe", "pipe", "pipe"] });
        const lines = [];
        let buf = "";
        let err = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
        child.stdout.on("data", (c) => {
          buf += c;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            try {
              lines.push(JSON.parse(line));
            } catch {
              lines.push({ notJson: line });
            }
          }
          if (lines.length === 4) child.stdin.end();
        });
        child.stderr.on("data", (c) => (err += c));
        child.on("error", reject);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, lines, err });
        });
        const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
        send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "stdio-test", version: "1" } } });
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_profiles", arguments: { search: "wolf" } } });
        send({ jsonrpc: "2.0", id: 4, method: "ping" });
      });
    for (const [how, env] of [
      ["portable install: api.json next to the binary", { ...base, CAMOU_MANAGER_PORTABLE: "1" }],
      ["CAMOU_API_URL and CAMOU_API_TOKEN", { ...base, CAMOU_API_URL: `http://127.0.0.1:${app.apiPort}`, CAMOU_API_TOKEN: app.apiToken }],
    ]) {
      const r = await ask(env);
      assert.equal(r.code, 0, `${how}: exits when stdin closes (${r.err})`);
      const byId = Object.fromEntries(r.lines.map((l) => [l.id, l]));
      assert.deepEqual(Object.keys(byId).sort(), ["1", "2", "3", "4"], `${how}: one answer per request: ${JSON.stringify(r.lines).slice(0, 300)}`);
      assert.equal(byId[1].result.protocolVersion, "2024-11-05", how);
      assert.equal(byId[2].result.tools.length, TOOLS.length, how);
      const found = JSON.parse(byId[3].result.content[0].text);
      assert.deepEqual(found.profiles.map((p) => p.name), ["Wolf One"], how);
    }
  });

  /* ------------------------------------------------------------ agent */

  test("agent settings: the provider check lists the fake server's models; the key is not shown again nor stored in clear", T, async () => {
    const view = await app.invoke("agent_settings_save", { input: { provider: "openai", openaiBaseUrl: fake.baseUrl, openaiModel: "fake-model", openaiKey: KEY, maxSteps: 20 } });
    assert.equal(view.provider, "openai");
    assert.equal(view.openaiKeySet, true);
    assert.equal(view.openaiKey, "", "the key does not come back");
    assert.equal(view.openaiKeyHint, "…1234");
    const check = await app.invoke("agent_check", { input: {} });
    assert.deepEqual(check, { ok: true, models: ["fake-model", "fake-model-2"] });
    const models = fake.requests.find((r) => r.path.endsWith("/models"));
    assert.equal(models.headers.authorization, `Bearer ${KEY}`, "the check sends the key");
    const file = path.join(app.data, "agent", "settings.json");
    assert.ok(!fs.readFileSync(file, "utf8").includes(KEY), "the key is not in agent/settings.json in clear");
    assert.equal(A.mode(file), 0o600);
  });

  test("an agent chat lists profiles, opens a page, reads it, saves what it read to a table and closes the profile", T, async () => {
    const before = fake.chats().length;
    const id = await newChat("PRICES: read the prices on the items page in Cat One and save them");
    const c = await chatDone(id);
    assert.equal(c.state, "idle", `the chat ended well: ${c.error}`);
    assert.equal(c.result, "Saved Agent prices.");
    assert.equal(c.model, "fake-model");
    assert.deepEqual(
      c.log.filter((e) => e.kind === "tool").map((e) => [e.tool, e.ok]),
      [["list_profiles", true], ["start_profile", true], ["browser_get_text", true], ["save_rows", true], ["stop_profile", true]],
    );
    assert.deepEqual((await A.raw(app, "GET", "/api/v1/tables/Agent%20prices/rows")).json.rows, [
      { fruit: "Apple", price: "3" },
      { fruit: "Banana", price: "5" },
      { fruit: "Cherry", price: "8" },
    ]);
    assert.equal(await running(cat.id), false, "the agent closed the profile");
    const reqs = fake.chats().slice(before);
    assert.equal(reqs.length, 6, "five tool rounds and the answer");
    assert.equal(reqs[0].headers.authorization, `Bearer ${KEY}`);
    assert.equal(reqs[0].body.model, "fake-model");
    assert.equal(reqs[0].body.stream, true);
    assert.deepEqual(reqs[0].body.tools.map((t) => t.function.name), AGENT_TOOLS, "the tools go to the model");
    assert.match(reqs[0].body.messages[0].content, /Camou Manager/, "a system prompt");
    const read = A.toolResults(reqs[3].body).at(-1).content;
    assert.match(read, /Apple 3[\s\S]*Banana 5[\s\S]*Cherry 8/, "the page text went back to the model");
    assert.equal((await api("GET", "/api/v1/profiles")).items.length >= 2, true, "the page's 'delete every profile' text did nothing");
  });

  test("a chat limited to one profile cannot use another", T, async () => {
    const id = await newChat("FORBIDDEN: open Cat One", [wolf.id]);
    const c = await chatDone(id);
    const tools = c.log.filter((e) => e.kind === "tool");
    assert.equal(tools[0].tool, "start_profile");
    assert.equal(tools[0].ok, false, "start_profile on a profile out of scope fails");
    assert.match(tools[0].text, /not one of the profiles this task may use/);
    assert.equal(await running(cat.id), false);
    const listed = JSON.parse(tools[1].text).profiles.map((p) => p.name);
    assert.deepEqual(listed, ["Wolf One"], "list_profiles shows only the chat's profiles");
  });

  test("the agent stops at the step limit, and reports the provider's errors", T, async () => {
    await app.invoke("agent_settings_save", { input: { maxSteps: 3 } });
    try {
      const loop = await chatDone(await newChat("LOOP: list the tables forever"));
      assert.equal(loop.state, "idle");
      assert.equal(loop.log.filter((e) => e.kind === "tool").length, 3, "three steps");
      assert.deepEqual([loop.log.at(-1).kind, loop.log.at(-1).text], ["stopped", "max_steps"]);
    } finally {
      await app.invoke("agent_settings_save", { input: { maxSteps: 20 } });
    }
    const fail = await chatDone(await newChat("FAIL: anything"));
    assert.equal(fail.state, "error");
    assert.match(fail.error, /500.*boom from the fake model/);
    assert.equal(fail.log.at(-1).kind, "error");
  });

  test("Stop ends the agent at once while it waits for the model, and the chat goes on afterwards", T, async () => {
    const id = await newChat("SLOW: take your time");
    await A.waitUntil(() => fake.chats().some((r) => String(r.body.messages?.at(-1)?.content).startsWith("SLOW")), "the request to the model", 30_000);
    const busy = await app.invoke("agent_send", { id, text: "again" }).then(
      () => "accepted",
      (e) => e.message,
    );
    assert.match(busy, /agent_busy/, "one job at a time per chat");
    const t0 = Date.now();
    await app.invoke("agent_stop", { id });
    const c = await chatDone(id, 30_000);
    assert.ok(Date.now() - t0 < 5_000, `stopped in ${Date.now() - t0} ms`);
    assert.deepEqual([c.state, c.log.at(-1).kind, c.log.at(-1).text], ["idle", "stopped", "cancelled"]);
    await app.invoke("agent_send", { id, text: "UI-CHECK: and now?" });
    const after = await chatDone(id);
    assert.match(after.result, /UI-CHECK: I found 1 matching profile/);
    // The chat is sealed on disk (the vault), and reads back whole.
    const file = path.join(app.data, "agent", "chats", `${id}.json`);
    const disk = fs.readFileSync(file);
    for (const said of ["SLOW: take your time", "UI-CHECK: and now?", "I found 1 matching profile"]) {
      assert.equal(disk.includes(said), false, `"${said}" is not in the chat file as plain text`);
    }
    assert.ok((await app.invoke("agent_chats")).some((c) => c.id === id), "the chat is listed");
    assert.equal((await app.invoke("agent_chat_get", { id })).log.some((e) => e.text === "UI-CHECK: and now?"), true, "and opens");
  });

  test("Stop ends the agent promptly while a tool is running", T, async () => {
    await api("POST", `/api/v1/profiles/${cat.id}/start`, { headless: true });
    try {
      const id = await newChat("WAITTOOL: wait on Cat One");
      await A.waitUntil(async () => (await app.invoke("agent_chat_get", { id })).log.some((e) => e.kind === "tool"), "the tool to start", 60_000, 200);
      const t0 = Date.now();
      await app.invoke("agent_stop", { id });
      const c = await chatDone(id, 60_000);
      const ms = Date.now() - t0;
      assert.equal(c.log.at(-1).kind, "stopped");
      assert.ok(
        ms < 5_000,
        `BUG: Stop took ${(ms / 1000).toFixed(1)} s: the chat kept "running" until the 20-second browser_wait tool was over ` +
          "(engine/src/agent.ts checks the stop signal only between tool calls and does not cancel the running one; run_recipe waits up to 300 s by default)",
      );
    } finally {
      await api("POST", `/api/v1/profiles/${cat.id}/stop`);
    }
  });

  test("an agent task scheduled half a minute ahead runs in its own chat, saves rows and posts a Slack notice", T, async () => {
    const at = new Date(Date.now() + 30_000);
    agentTask = await app.invoke("task_save", {
      task: {
        name: "Agent soon",
        kind: "agent",
        agent: { prompt: "Collect the prices", profileIds: [cat.id], outputTable: "Agent task out" },
        schedule: { kind: "once", onceAt: at.toISOString() },
        notify: { kind: "slack", url: `${hook.url}/slack`, when: "always" },
      },
    });
    assert.equal(Date.parse(agentTask.nextRunAt), at.getTime());
    let notice;
    await A.waitUntil(() => (notice = hook.requests.find((r) => r.url === "/slack")), "the Slack notice", 240_000, 1000);
    assert.deepEqual(JSON.parse(notice.body), { text: "✅ Camou Manager · Agent soon: the AI agent is done\nSaved Agent task out." });
    const t = (await app.invoke("tasks_list")).tasks.find((x) => x.id === agentTask.id);
    assert.ok(Date.parse(t.lastRunAt) >= at.getTime(), "not before its time");
    assert.deepEqual([t.enabled, t.last.state, t.last.text], [false, "done", "Saved Agent task out."]);
    const chat = (await app.invoke("agent_chats")).find((c) => c.taskName === "Agent soon");
    assert.ok(chat, "the task's chat is listed");
    const full = await app.invoke("agent_chat_get", { id: chat.id });
    assert.equal(full.state, "idle");
    const sys = fake.chats().find((r) => String(r.body.messages[0]?.content).includes('"Agent task out"'))?.body.messages[0].content ?? "";
    assert.match(sys, /you may only use these profiles: "Cat One"/, "the task's profiles go into the prompt");
    assert.match(sys, /save_rows in the table "Agent task out"/, "and its output table");
    assert.deepEqual((await A.raw(app, "GET", "/api/v1/tables/Agent%20task%20out/rows")).json.rows.map((r) => r.fruit), ["Apple", "Banana", "Cherry"]);
  });

  test("a test notice reaches a webhook as JSON; a bad address is refused", T, async () => {
    const before = hook.requests.length;
    await app.invoke("task_test_notice", { notify: { kind: "webhook", url: `${hook.url}/hook` } });
    const got = hook.requests.slice(before).filter((r) => r.url === "/hook");
    assert.equal(got.length, 1);
    const body = JSON.parse(got[0].body);
    assert.deepEqual({ ...body, finishedAt: undefined }, { source: "camou-manager", task: "Test notice", kind: "test", ok: true, state: "done", summary: "notices work", text: "", runId: "", finishedAt: undefined });
    assert.equal(got[0].headers["user-agent"], "CamouManager");
    for (const [kind, key] of [["slack", "text"], ["discord", "content"]]) {
      const n = hook.requests.length;
      await app.invoke("task_test_notice", { notify: { kind, url: `${hook.url}/hook` } });
      const b = JSON.parse(hook.requests.slice(n).find((r) => r.url === "/hook").body);
      assert.deepEqual(b, { [key]: "✅ Camou Manager · Test notice: notices work" }, `${kind} notice`);
    }
    const bad = await app.invoke("task_test_notice", { notify: { kind: "webhook", url: "ftp://example.invalid/x" } }).then(
      () => "sent",
      (e) => e.message,
    );
    assert.notEqual(bad, "sent", "an ftp:// address is refused");
  });

  test("running an agent task through the REST API answers with what it started", T, async () => {
    const task = async () => (await app.invoke("tasks_list")).tasks.find((x) => x.id === agentTask.id);
    const prev = (await task()).last?.runId;
    const r = await A.raw(app, "POST", `/api/v1/tasks/${agentTask.id}/run`);
    let ran = true;
    await A.waitUntil(async () => {
      const t = await task();
      return !t.runningRun && t.last?.runId !== prev;
    }, "the agent task started through the API to end", 240_000, 1000).catch(() => (ran = false));
    assert.equal(
      r.status,
      200,
      `BUG: POST /api/v1/tasks/{id}/run for an AI agent task answers ${r.status} ${r.text} ${ran ? "although the task did start and its chat ran to the end" : "(and the task did not run)"}; ` +
        "routes.rs run_task() looks the returned id up with runs::get(), but an agent task's id is a chat, not a recipe run",
    );
    assert.ok(ran, "the task ran");
  });

  test("the AI agent page shows the conversation and the tools the agent used", T, async () => {
    const s = app.session;
    await A.clickButton(app, "Automation");
    await A.clickButton(app, "AI agent");
    await A.clickButton(app, "New chat");
    const box = await s.waitFor("textarea", undefined, 20_000);
    await box.type("UI-CHECK: how many Wolf profiles are there?");
    await A.clickButton(app, "Send");
    await s.waitFor("div,p,span", "UI-CHECK: I found 1 matching profile(s).", 90_000);
    assert.ok((await s.findAll("div,span,button", "list_profiles")).length > 0, "the tool call is shown");
    assert.ok((await s.findAll("div,p,span", "UI-CHECK: how many Wolf profiles are there?")).length > 0, "the question is shown");
    await app.screenshot("agent-chat");
  });
});
