// PLAN M2: the user in the built-in AI agent's loop, with a real Camoucat
// browser and a local fake OpenAI-compatible model (never a real provider).
// The agent asks the user (ask_user) and gets the answer, a timeout or Stop;
// it asks the user to take a profile over (request_takeover) and waits; the
// user takes a profile over while the agent works, its next browser action
// waits and is not run; the user gives control back with a note and the
// agent gets the note and the page as it is now. MCP clients are refused
// while the user has the profile. The window shows the question, the bar and
// the mark on the profile list; the REST API shows the state and takes the
// answers and the hand-back.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { playwright, webServer } from "./harness.mjs";
import * as A from "./automation-helpers.mjs";

const T = { timeout: 600_000 };
const PROFILE = "Hand One";

describe("the user in the AI agent's loop (PLAN M2)", { timeout: 3_600_000 }, () => {
  let app;
  let web;
  let fake;
  let hand;

  const api = async (method, route, body) => {
    const r = await A.raw(app, method, route, { body });
    assert.ok(r.status >= 200 && r.status < 300, `${method} ${route}: ${r.status} ${r.text.slice(0, 400)}`);
    return r.json;
  };
  const handoff = () => api("GET", "/api/v1/agent/handoff");
  const chat = (id) => app.invoke("agent_chat_get", { id });
  const chatDone = async (id, timeoutMs = 180_000) => {
    await A.waitUntil(async () => (await chat(id)).state !== "running", `agent chat ${id} to finish`, timeoutMs, 250);
    return chat(id);
  };
  const newChat = async (text) => {
    const c = await app.invoke("agent_chat_new", { title: null, profiles: null });
    await app.invoke("agent_send", { id: c.id, text });
    return c.id;
  };
  const questionOf = async (chatId) => {
    let q;
    await A.waitUntil(async () => (q = (await handoff()).questions.find((x) => x.chatId === chatId)), "the agent's question", 90_000, 250);
    return q;
  };
  const holdOf = async (pred, what) => {
    let h;
    await A.waitUntil(async () => (h = (await handoff()).holds.find(pred)), what, 90_000, 250);
    return h;
  };
  const mcpText = async (name, args) => {
    const r = await A.mcpTool(app, name, args);
    return { error: r.isError === true, text: A.toolText(r) };
  };
  /** The model's tool results in the last request of a chat's turn that has `marker` in its user message. */
  const lastRequestFor = (marker) => fake.chats().filter((r) => (r.body.messages ?? []).some((m) => m.role === "user" && String(m.content).startsWith(marker))).at(-1);
  /** Open the AI agent page on a chat, by its title in the list. */
  const showChat = async (title) => {
    await A.clickButton(app, "Automation");
    await A.clickButton(app, "AI agent");
    const item = await app.session.waitFor("aside button", title, 30_000);
    await item.click();
  };

  before(async () => {
    const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
    web = await webServer({
      "/login": (req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          page(
            "Sign in",
            `<h1>Sign in</h1><p>Please solve the captcha to continue.</p>
             <form action="/session" method="post"><label for="user">Username</label> <input id="user" name="user"> <button type="submit">Log in</button></form>`,
          ),
        );
      },
      "/session": (req, res, body) => {
        const user = new URLSearchParams(body).get("user") ?? "";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(page("Inbox", `<h1>Inbox</h1><p id="welcome">Welcome back, ${user.replace(/[<>&"]/g, "")}</p>`));
      },
    });
    // The model: scripted by the first word of the user's message and the
    // tool results it has had since.
    fake = await A.fakeOpenAi((body) => {
      const msgs = body.messages ?? [];
      const lastUser = msgs.map((m) => m.role).lastIndexOf("user");
      const user = String(msgs[lastUser]?.content ?? "");
      const turn = msgs.slice(lastUser + 1).filter((m) => m.role === "tool");
      const n = turn.length;
      if (user.startsWith("ASK:")) {
        if (n === 0) return { calls: [{ name: "ask_user", args: { question: "Which plan should I pick?", choices: ["Basic", "Pro"] } }] };
        return { text: `ASKED: ${turn[0].content}` };
      }
      if (user.startsWith("ASKSHORT:")) {
        if (n === 0) return { calls: [{ name: "ask_user", args: { question: "Anyone there?", timeout_minutes: 1 } }] };
        return { text: `ASKSHORT: ${turn[0].content}` };
      }
      if (user.startsWith("TAKEOVER:")) {
        if (n === 0) return { calls: [{ name: "start_profile", args: { profile: PROFILE, url: `${web.url}/login` } }] };
        if (n === 1) return { calls: [{ name: "request_takeover", args: { profile: PROFILE, reason: "Please solve the captcha and log in" } }] };
        return { text: `BACK: ${turn[1].content}` };
      }
      if (user.startsWith("WAITHOLD:")) {
        if (n === 0) return { calls: [{ name: "request_takeover", args: { profile: PROFILE, reason: "Check the page" } }] };
        return { text: "WAITHOLD done" };
      }
      if (user.startsWith("BUSY:")) {
        if (n === 0) return { calls: [{ name: "browser_snapshot", args: { profile: PROFILE } }] };
        // Planned on the page before the user takes it; sent a few seconds later.
        if (n === 1) return { delayMs: 6000, calls: [{ name: "browser_click", args: { profile: PROFILE, ref: A.refOf(turn[0].content, "button", "Log in"), snapshot: false } }] };
        return { text: `AFTER: ${turn[1].content}` };
      }
      if (user.startsWith("HOLDEND:")) {
        if (n === 0) return { calls: [{ name: "browser_snapshot", args: { profile: PROFILE } }] };
        return { delayMs: 5000, text: "nothing more to do" };
      }
      return { text: "ok" };
    });
    app = await A.startAutomationApp({ name: "agent-handoff", settings: { language: "en" } });
    hand = (await api("POST", "/api/v1/profiles", { name: PROFILE, engine: "camoucat" })).items[0];
    await app.invoke("agent_settings_save", { input: { provider: "openai", openaiBaseUrl: fake.baseUrl, openaiModel: "fake-model", openaiKey: "sk-test-not-a-real-key-0000", maxSteps: 20 } });
  }, { timeout: 1_200_000 });

  after(async () => {
    if (hand) await A.raw(app, "POST", `/api/v1/profiles/${hand.id}/stop`).catch(() => {});
    await app?.stop();
    await A.closeServers(web, fake);
  });

  test("the agent gets ask_user and request_takeover; MCP clients get request_takeover only", T, async () => {
    const id = await newChat("ASK: hello");
    const q = await questionOf(id);
    await app.invoke("agent_answer", { questionId: q.id, answer: "Basic", dismiss: false });
    await chatDone(id);
    const tools = fake.chats().at(-1).body.tools.map((t) => t.function.name);
    assert.ok(tools.includes("ask_user") && tools.includes("request_takeover"), tools.join(", "));
    const mcp = (await A.mcp(app, "tools/list", {})).json.result.tools.map((t) => t.name);
    assert.ok(mcp.includes("request_takeover"));
    assert.ok(!mcp.includes("ask_user"), "MCP clients ask their user in their own chat");
  });

  test("a question shows in the window and in the REST API; the user's choice goes back to the model", T, async () => {
    const id = await newChat("ASK: pick a plan for me");
    const q = await questionOf(id);
    assert.deepEqual([q.text, q.choices, q.chatTitle], ["Which plan should I pick?", ["Basic", "Pro"], "ASK: pick a plan for me"]);
    assert.ok(Date.parse(q.expiresAt) - Date.parse(q.askedAt) >= 9 * 60_000, "the default wait is ten minutes");
    assert.equal((await chat(id)).state, "running", "the agent waits");
    await showChat("ASK: pick a plan for me");
    await app.session.waitFor("section", "Which plan should I pick?", 30_000);
    await app.screenshot("agent-question");
    await A.clickButton(app, "Pro");
    const c = await chatDone(id);
    assert.equal(c.state, "idle", `the chat ended well: ${c.error}`);
    assert.equal(c.result, "ASKED: The user answered: Pro");
    const entry = c.log.find((e) => e.kind === "question");
    assert.deepEqual([entry.text, entry.outcome, entry.answer], ["Which plan should I pick?", "answered", "Pro"], "the log keeps the question and the answer");
    assert.deepEqual((await handoff()).questions, [], "nothing left open");
    await app.session.waitFor("div,p,span", "ASKED: The user answered: Pro", 30_000);
  });

  test("an answer through the REST API; a settled question is refused; Stop while the agent asks clears the question", T, async () => {
    const id = await newChat("ASK: again");
    const q = await questionOf(id);
    assert.deepEqual(await api("POST", `/api/v1/agent/questions/${q.id}/answer`, { answer: "Basic" }), { answered: q.id });
    assert.equal((await chatDone(id)).result, "ASKED: The user answered: Basic");
    const again = await A.raw(app, "POST", `/api/v1/agent/questions/${q.id}/answer`, { body: { answer: "Pro" } });
    assert.equal(again.status, 409, again.text);
    assert.equal(again.json.error.code, "question_gone");

    const stopped = await newChat("ASK: and stop");
    await questionOf(stopped);
    const t0 = Date.now();
    await app.invoke("agent_stop", { id: stopped });
    const c = await chatDone(stopped, 30_000);
    assert.ok(Date.now() - t0 < 5_000, `Stop took ${Date.now() - t0} ms`);
    assert.deepEqual([c.state, c.log.at(-1).kind, c.log.at(-1).text], ["idle", "stopped", "cancelled"]);
    assert.equal(c.log.find((e) => e.kind === "question").outcome, "cancelled");
    assert.deepEqual((await handoff()).questions, [], "the question went with the run");
  });

  test("a question nobody answers times out and the agent is told so", T, async () => {
    const id = await newChat("ASKSHORT: hello?");
    const q = await questionOf(id);
    assert.ok(Math.abs(Date.parse(q.expiresAt) - Date.parse(q.askedAt) - 60_000) < 2_000, "one minute");
    const c = await chatDone(id, 150_000);
    assert.match(c.result, /^ASKSHORT: No answer: the user did not answer within 1 minute\(s\)\. Do not wait for them/);
    assert.equal(c.log.find((e) => e.kind === "question").outcome, "timeout");
    assert.deepEqual((await handoff()).questions, []);
  });

  test("request_takeover: the agent waits, MCP is refused, the user logs in and returns control with a note; the agent gets the note and the page as it is now", T, async () => {
    const id = await newChat("TAKEOVER: log in to Hand One");
    const h = await holdOf((x) => x.profileId === hand.id && x.waiting, "the agent to ask for a take-over and wait");
    assert.deepEqual([h.by, h.source, h.reason, h.chatId, h.chats], ["agent", "agent", "Please solve the captcha and log in", id, [id]]);
    assert.equal((await chat(id)).state, "running");
    assert.ok((await chat(id)).log.some((e) => e.kind === "takeover" && e.input?.by === "agent"), "the log says the agent asked");

    // MCP clients leave the profile alone meanwhile; list_profiles says why.
    const refused = await mcpText("browser_snapshot", { profile: PROFILE });
    assert.equal(refused.error, true);
    assert.match(refused.text, /The user has taken control of "Hand One" \(Please solve the captcha and log in\)/);
    assert.equal(JSON.parse((await mcpText("list_profiles", { search: PROFILE })).text).profiles[0].userControl, true);

    // The window: the bar in the chat, the mark on the profile list.
    await showChat("TAKEOVER: log in to Hand One");
    await app.session.waitFor("section", "You have control of “Hand One”", 30_000);
    await app.session.waitFor("section", "The agent asks you: Please solve the captcha and log in", 10_000);
    await app.screenshot("agent-takeover-bar");
    await (await app.session.waitFor("nav button", "Profiles")).click();
    await app.session.waitFor("[data-handoff]", "AI waits for you", 30_000);

    // The user logs in in the profile's browser.
    const au = await api("GET", `/api/v1/profiles/${hand.id}/automation`);
    const b = await playwright.firefox.connect(au.playwright.wsEndpoint, { timeout: 60_000 });
    try {
      let page;
      await A.waitUntil(() => (page = b.contexts()[0].pages().find((p) => p.url().endsWith("/login"))), "the login page", 30_000);
      await page.getByLabel("Username").fill("alice");
      await page.getByRole("button", { name: "Log in" }).click();
      await page.locator("#welcome").waitFor();
    } finally {
      await b.close();
    }
    assert.equal((await chat(id)).state, "running", "the agent still waits");

    // …and gives control back from the chat, with a note.
    await showChat("TAKEOVER: log in to Hand One");
    const box = await app.session.waitFor('input[placeholder="Note for the agent (optional)"]', undefined, 30_000);
    await box.type("Logged in as alice for you");
    await A.clickButton(app, "Return control");
    const c = await chatDone(id);
    assert.equal(c.state, "idle", `the chat ended well: ${c.error}`);
    assert.match(c.result, /^BACK: The user has given "Hand One" back to you\.\nNote from the user: Logged in as alice for you\nCurrent page:/);
    assert.match(c.result, /Welcome back, alice/, "a fresh snapshot of the page the user left");
    const back = c.log.find((e) => e.kind === "handback");
    assert.deepEqual([back.tool, back.text, back.outcome], [PROFILE, "Logged in as alice for you", "returned"]);
    assert.deepEqual((await handoff()).holds, []);
    const now = await mcpText("browser_snapshot", { profile: PROFILE });
    assert.equal(now.error, false, now.text);
    assert.match(now.text, /Welcome back, alice/, "MCP clients may act again");
  });

  test("the user takes over while the agent works: its next browser action waits and is never run; the REST API returns control with a note", T, async () => {
    await mcpText("browser_navigate", { profile: PROFILE, url: `${web.url}/login`, snapshot: false });
    const posts = () => web.requests.filter((r) => r.method === "POST" && r.url === "/session").length;
    const before = posts();
    const id = await newChat("BUSY: look at Hand One");
    await A.waitUntil(async () => (await chat(id)).log.some((e) => e.kind === "tool" && e.tool === "browser_snapshot" && e.ok), "the agent's first look", 60_000, 200);
    const taken = await api("POST", `/api/v1/profiles/${hand.id}/take-control`, { reason: "checking something" });
    assert.deepEqual([taken.by, taken.source, taken.chats], ["user", "user", [id]], "the chat that uses the profile waits");
    await holdOf((x) => x.profileId === hand.id && x.waiting, "the agent's click to wait");
    await A.sleep(1500);
    assert.equal(posts(), before, "the click was not run");
    assert.ok(!(await chat(id)).log.some((e) => e.tool === "browser_click"), "nor sent to the app");
    const r = await api("POST", `/api/v1/profiles/${hand.id}/return-control`, { note: "Use the Pro plan" });
    assert.equal(r.returned, hand.id);
    const c = await chatDone(id);
    assert.match(c.result, /^AFTER: The user took control of "Hand One" while you were working and has given it back\. Your browser_click call was not run/);
    assert.match(c.result, /Note from the user: Use the Pro plan\nCurrent page:[\s\S]*Log in/);
    assert.equal(posts(), before, "the old click never ran");
    const tool = lastRequestFor("BUSY:").body.messages.filter((m) => m.role === "tool").at(-1).content;
    assert.match(tool, /Your browser_click call was not run/, "the model read it as the click's result");

    const twice = await A.raw(app, "POST", `/api/v1/profiles/${hand.id}/return-control`, { body: {} });
    assert.equal(twice.status, 409, twice.text);
    assert.equal(twice.json.error.code, "not_held");
  });

  test("a take-over made in a chat ends with that chat's run; Stop works while the agent waits for a profile", T, async () => {
    const id = await newChat("HOLDEND: look and stop");
    await A.waitUntil(async () => (await chat(id)).log.some((e) => e.tool === "browser_snapshot" && e.ok), "the agent's look", 60_000, 200);
    const h = await app.invoke("agent_take_over", { profileId: hand.id, chatId: id, reason: null });
    assert.equal(h.chatId, id);
    assert.equal((await handoff()).holds.length, 1);
    await chatDone(id);
    await A.waitUntil(async () => (await handoff()).holds.length === 0, "the take-over to end with the run", 10_000);

    const waiting = await newChat("WAITHOLD: ask me");
    await holdOf((x) => x.chatId === waiting && x.waiting, "the agent to wait for the profile");
    const t0 = Date.now();
    await app.invoke("agent_stop", { id: waiting });
    const c = await chatDone(waiting, 30_000);
    assert.ok(Date.now() - t0 < 5_000, `Stop took ${Date.now() - t0} ms`);
    assert.deepEqual([c.log.at(-1).kind, c.log.at(-1).text], ["stopped", "cancelled"]);
    await A.waitUntil(async () => (await handoff()).holds.length === 0, "nothing left in the user's hands", 10_000);

    // Taking over a profile that is not running is refused.
    await api("POST", `/api/v1/profiles/${hand.id}/stop`);
    const closed = await A.raw(app, "POST", `/api/v1/profiles/${hand.id}/take-control`, { body: {} });
    assert.equal(closed.status, 409, closed.text);
    assert.equal(closed.json.error.code, "not_running");
  });
});
