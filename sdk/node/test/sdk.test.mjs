// SDK tests against a small fake of the API (no app needed): npm test
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { ApiError, CamouManager, discover } from "../camou-manager.mjs";

const TOKEN = "t0k";
const seen = [];
let server, url;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method, url: req.url, body });
      const send = (status, data) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: "unauthorized", message: "a valid API token is required" } });
      const p = req.url.split("?")[0];
      if (p === "/api/v1/profiles" && req.method === "GET") return send(200, { total: 2, items: [{ id: "a", name: "Shop 1" }, { id: "b", name: "Shop 10" }] });
      if (p === "/api/v1/profiles" && req.method === "POST") return send(200, { items: [{ ...body, id: "new" }] });
      if (p === "/api/v1/profiles/a" && req.method === "GET") return send(200, { id: "a", engine: "camouwolf" });
      if (p === "/api/v1/profiles/b" && req.method === "GET") return send(200, { id: "b", engine: "camoucat" });
      if (p === "/api/v1/profiles/a/start") {
        const cdp = body.remoteDebugging ? { url: "http://127.0.0.1:2", wsEndpoint: "ws://127.0.0.1:2/devtools/browser/x" } : null;
        return send(200, { started: true, profile: { id: "a" }, automation: { playwright: { wsEndpoint: "ws://127.0.0.1:1/x", browserType: "chromium", version: "1.62.1" }, cdp } });
      }
      if (p === "/api/v1/proxies/check") return send(200, { total: 1, alive: 1, items: [{ id: "x1", check: { ok: true, udp: true, udpIp: "203.0.113.9" } }] });
      if (p.startsWith("/api/v1/recipes/") && p.endsWith("/run")) return send(200, { id: "r1", state: "running" });
      if (p === "/api/v1/agent/handoff") return send(200, { questions: [{ id: "q1", chatId: "c1", text: "Which plan?", choices: ["Pro"] }], holds: [], driving: { c1: ["a"] } });
      if (p.startsWith("/api/v1/agent/questions/")) return send(200, { answered: decodeURIComponent(p.split("/")[5]) });
      if (p === "/api/v1/profiles/a/take-control") return send(200, { id: "h1", profileId: "a", by: "user", chats: ["c1"], waiting: false });
      if (p === "/api/v1/profiles/a/return-control") return send(200, { returned: "a", holdId: "h1" });
      if (p === "/api/v1/runs/r1") return send(200, { id: "r1", state: seen.filter((x) => x.url.startsWith("/api/v1/runs/r1")).length < 2 ? "running" : "done" });
      send(404, { error: { code: "not_found", message: "no profile x" } });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  seen.length = 0;
  for (const k of ["CAMOU_API_URL", "CAMOU_API_TOKEN", "CAMOU_MANAGER_DATA"]) delete process.env[k];
});

test("finds the app from api.json, and the environment wins", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-"));
  fs.writeFileSync(path.join(dir, "api.json"), JSON.stringify({ url: url + "/", token: TOKEN }));
  process.env.CAMOU_MANAGER_DATA = dir;
  assert.deepEqual(discover(), { url, token: TOKEN });
  assert.equal((await new CamouManager().profiles()).length, 2);
  process.env.CAMOU_API_URL = "http://x";
  process.env.CAMOU_API_TOKEN = "y";
  assert.deepEqual(discover(), { url: "http://x", token: "y" });
  fs.rmSync(dir, { recursive: true });
});

test("filters and find", async () => {
  const cm = new CamouManager({ url, token: TOKEN });
  assert.equal((await cm.find("Shop 1")).id, "a");
  assert.equal(await cm.find("Shop"), null);
  await cm.profiles({ group: "Facebook", running: false });
  assert.match(seen.at(-1).url, /group=Facebook/);
  assert.match(seen.at(-1).url, /running=false/);
  assert.doesNotMatch(seen.at(-1).url, /trash/);
});

test("create sends the settings flat with count 1", async () => {
  const p = await new CamouManager({ url, token: TOKEN }).createProfile({ name: "X", proxy: "socks5://u:p@h:1" });
  assert.equal(p.id, "new");
  assert.deepEqual(seen.at(-1).body, { name: "X", proxy: "socks5://u:p@h:1", count: 1 });
});

test("errors carry code and status", async () => {
  await assert.rejects(new CamouManager({ url, token: TOKEN }).profile("x"), (e) => e instanceof ApiError && e.status === 404 && e.code === "not_found");
  await assert.rejects(new CamouManager({ url, token: "bad" }).status(), (e) => e.code === "unauthorized");
  await assert.rejects(new CamouManager({ url: "http://127.0.0.1:9", token: TOKEN, timeoutMs: 3000 }).status(), (e) => e.code === "unreachable");
});

test("connect picks the engine's browser type; Puppeteer asks for the DevTools port", async () => {
  const cm = new CamouManager({ url, token: TOKEN });
  const calls = [];
  const fakeType = { connect: async (ws) => (calls.push(ws), { contexts: () => ["ctx"] }) };
  const { context } = await cm.connect({ chromium: fakeType }, "a", { headless: true });
  assert.equal(context, "ctx");
  assert.deepEqual(calls, ["ws://127.0.0.1:1/x"]);
  assert.deepEqual(seen.at(-1).body, { headless: true, remoteDebugging: false });
  let opts;
  await cm.connectPuppeteer({ connect: async (o) => ((opts = o), "pb") }, "a");
  assert.equal(opts.browserWSEndpoint, "ws://127.0.0.1:2/devtools/browser/x");
  assert.equal(seen.at(-1).body.remoteDebugging, true);
  await assert.rejects(cm.connect({}, "a"), /no chromium/);
  await assert.rejects(cm.connectPuppeteer({ connect: async () => "x" }, "b"), (e) => e.code === "unsupported");
});

test("runRecipe sends names as they are and waits for the end", async () => {
  const cm = new CamouManager({ url, token: TOKEN });
  const run = await cm.runRecipe("Đăng nhập", { profiles: ["Shop 1"], dataTable: "Tài khoản", poll: 1 });
  assert.equal(run.state, "done");
  assert.equal(seen[0].url, "/api/v1/recipes/%C4%90%C4%83ng%20nh%E1%BA%ADp/run");
  assert.deepEqual(seen[0].body, { profiles: ["Shop 1"], groups: [], tags: [], vars: {}, dataTable: "Tài khoản" });
  assert.deepEqual(
    seen.slice(1).map((x) => x.url),
    ["/api/v1/runs/r1?wait=1", "/api/v1/runs/r1?wait=1"],
  );
});

test("checkProxies posts the ids and gives each result with its UDP part", async () => {
  const cm = new CamouManager({ url, token: TOKEN });
  const r = await cm.checkProxies(["x1"]);
  assert.deepEqual(seen.at(-1), { method: "POST", url: "/api/v1/proxies/check", body: { ids: ["x1"], lookup: true } });
  assert.deepEqual([r.items[0].check.udp, r.items[0].check.udpIp], [true, "203.0.113.9"]);
  await cm.checkProxies(undefined, { lookup: false });
  assert.deepEqual(seen.at(-1).body, { lookup: false }, "without ids: all of them");
});

test("the AI agent's questions are answered, and a profile is taken and given back with a note", async () => {
  const cm = new CamouManager({ url, token: TOKEN });
  const h = await cm.agentHandoff();
  assert.equal(h.questions[0].text, "Which plan?");
  assert.deepEqual(await cm.answerQuestion("q1", "Pro"), { answered: "q1" });
  assert.deepEqual(seen.at(-1), { method: "POST", url: "/api/v1/agent/questions/q1/answer", body: { answer: "Pro" } });
  await cm.dismissQuestion("q1");
  assert.deepEqual(seen.at(-1).body, { dismiss: true });
  assert.equal((await cm.takeControl("a", { reason: "captcha" })).id, "h1");
  assert.deepEqual(seen.at(-1), { method: "POST", url: "/api/v1/profiles/a/take-control", body: { reason: "captcha" } });
  assert.deepEqual(await cm.returnControl("a", { note: "logged in" }), { returned: "a", holdId: "h1" });
  assert.deepEqual(seen.at(-1).body, { note: "logged in" });
  await cm.returnControl("a");
  assert.deepEqual(seen.at(-1).body, {});
});
