import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import * as agent from "../agent.js";

/*
 * The user in the loop (M2): ask_user, take-overs by the user and at the
 * agent's request, Stop while waiting. The model is a local stand-in for an
 * OpenAI-compatible server (one Claude case too); no real provider is called.
 */

type Answer = { calls?: { name: string; args: unknown }[]; text?: string };
type Script = (body: Record<string, unknown>, n: number) => Answer | Promise<Answer>;

function fakeModel() {
  const seen: Record<string, unknown>[] = [];
  let script: Script = () => ({ text: "ok" });
  const s = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      seen.push(body);
      const a = await script(body, seen.length);
      reply(res, a, seen.length);
    });
  });
  return {
    s,
    seen,
    use: (f: Script) => {
      script = f;
      seen.length = 0;
    },
    url: () => `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`,
  };
}

function reply(res: ServerResponse, a: Answer, n: number) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  if (a.calls?.length) {
    a.calls.forEach((c, i) => chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `call_${n}_${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }] } }] }));
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  } else {
    chunk({ choices: [{ index: 0, delta: { content: a.text ?? "" }, finish_reason: "stop" }] });
  }
  res.end("data: [DONE]\n\n");
}

/** The tool messages the model got back in a request. */
function toolMessages(body: Record<string, unknown>): string[] {
  return (body.messages as Record<string, unknown>[]).filter((m) => m.role === "tool").map((m) => String(m.content));
}

async function until(f: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const TOOLS = ["ask_user", "request_takeover", "list_profiles", "browser_click", "browser_snapshot"].map((name) => ({ name, description: name, input_schema: { type: "object", properties: {} } }));
const HOLD = { id: "hold-1", profileId: "p1", name: "Shop A", by: "user" };

describe("agent: the user in the loop", () => {
  const model = fakeModel();
  let calls: { id: string; name: string; input: Record<string, unknown> }[] = [];
  /** What the app answers a tool call with; the default reads a page. */
  let app: (name: string, input: Record<string, unknown>) => Record<string, unknown> = () => ({ content: [{ type: "text", text: "ok" }] });

  const start = (session: string, text = "go") =>
    agent.run({
      session,
      provider: { kind: "openai", apiKey: "", baseUrl: model.url(), model: "fake" },
      system: "SYS",
      messages: [{ role: "user", content: text }],
      tools: TOOLS,
    });

  before(async () => {
    await new Promise<void>((r) => model.s.listen(0, "127.0.0.1", r));
    agent.setToolRunner(async (_s, id, name, input) => {
      calls.push({ id, name, input: input as Record<string, unknown> });
      return app(name, input as Record<string, unknown>);
    });
  });
  beforeEach(() => {
    calls = [];
    app = (name) => ({ content: [{ type: "text", text: name === "browser_snapshot" ? '- heading "Welcome back" [ref=e1]' : "ok" }] });
    agent.setMinuteMs(60_000);
  });
  after(() => model.s.close());

  it("asks the user and gives the model the answer", async () => {
    model.use((_b, n) => (n === 1 ? { calls: [{ name: "ask_user", args: { question: "Which account?", choices: ["Work", "Home", "Work"] } }] } : { text: "done" }));
    const run = start("q1");
    await until(() => agent.answer({ session: "q1", id: "nope", answer: "x" }).ok === false && model.seen.length === 1, "the first request");
    // The question is open once the model's answer has been read.
    await until(() => {
      try {
        return agent.answer({ session: "q1", id: "call_1_0", answer: "  Home " }).ok;
      } catch {
        return false;
      }
    }, "the question");
    const r = await run;
    assert.equal(r.stop, "done");
    assert.deepEqual(toolMessages(model.seen[1]), ["The user answered: Home"]);
    assert.deepEqual(calls, [], "ask_user never goes to the app's tools");
    assert.deepEqual(agent.answer({ session: "q1", id: "call_1_0", answer: "late" }), { ok: false }, "a settled question takes no second answer");
  });

  it("checks the question and refuses an empty answer", async () => {
    model.use((_b, n) =>
      n === 1
        ? { calls: [{ name: "ask_user", args: { question: "" } }, { name: "ask_user", args: { question: "Pick", choices: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] } }] }
        : n === 2
          ? { calls: [{ name: "ask_user", args: { question: "Code?" } }] }
          : { text: "done" },
    );
    const run = start("q2");
    await until(() => model.seen.length === 2, "the second request");
    assert.deepEqual(toolMessages(model.seen[1]), ["Error: Invalid input: question is required.", "Error: Invalid input: choices is a list of at most 8 short answers."]);
    await until(() => {
      try {
        return agent.answer({ session: "q2", id: "call_2_0", answer: "   " }).ok;
      } catch (e) {
        assert.match(String(e), /write an answer/);
        return true;
      }
    }, "the empty answer to be refused");
    assert.equal(agent.answer({ session: "q2", id: "call_2_0", dismiss: true }).ok, true);
    await run;
    assert.match(toolMessages(model.seen[2]).at(-1) ?? "", /closed the question without answering\. Do not ask it again/);
  });

  it("a question nobody answers times out with a clear result", async () => {
    agent.setMinuteMs(20);
    model.use((_b, n) => (n === 1 ? { calls: [{ name: "ask_user", args: { question: "Still there?", timeout_minutes: 1 } }] } : { text: "went on" }));
    const r = await start("q3");
    assert.equal(r.stop, "done");
    assert.equal(toolMessages(model.seen[1])[0], "No answer: the user did not answer within 1 minute(s). Do not wait for them: go on without it if you safely can, or stop and say what you need.");
  });

  it("Stop ends a run that waits for an answer, and the question is gone", async () => {
    model.use(() => ({ calls: [{ name: "ask_user", args: { question: "Wait for me?" } }] }));
    const run = start("q4");
    await until(() => model.seen.length === 1, "the request");
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    assert.deepEqual(agent.cancel({ session: "q4" }), { cancelled: true });
    const r = await run;
    assert.ok(Date.now() - t0 < 1000, "at once");
    assert.equal(r.stop, "cancelled");
    const last = (r.messages as Record<string, unknown>[]).at(-1);
    assert.deepEqual(last, { role: "tool", tool_call_id: "call_1_0", content: `Error: ${agent.STOPPED_TOOL}` }, "the call is answered");
    assert.deepEqual(agent.answer({ session: "q4", id: "call_1_0", answer: "yes" }), { ok: false });
  });

  it("request_takeover waits for the user, then hands back their note and the page as it is now", async () => {
    app = (name) =>
      name === "request_takeover"
        ? { content: [{ type: "text", text: 'Asked the user to take over "Shop A".' }], hold: { ...HOLD, by: "agent", reason: "captcha" } }
        : { content: [{ type: "text", text: '- heading "Inbox" [ref=e1]' }] };
    model.use((_b, n) => (n === 1 ? { calls: [{ name: "request_takeover", args: { profile: "Shop A", reason: "captcha" } }] } : { text: "thanks" }));
    const run = start("t1");
    await until(() => calls.length === 1, "request_takeover to reach the app");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(model.seen.length, 1, "the agent waits while the user has the profile");
    assert.deepEqual(agent.control({ session: "t1", op: "return", hold: HOLD, note: "Solved the captcha, you are logged in" }), { ok: true });
    const r = await run;
    assert.equal(r.stop, "done");
    assert.deepEqual(calls.map((c) => [c.name, c.input]), [
      ["request_takeover", { profile: "Shop A", reason: "captcha" }],
      ["browser_snapshot", { profile: "p1" }],
    ]);
    assert.equal(calls[1].id, "call_1_0:page");
    assert.equal(toolMessages(model.seen[1])[0], 'The user has given "Shop A" back to you.\nNote from the user: Solved the captcha, you are logged in\nCurrent page:\n- heading "Inbox" [ref=e1]');
  });

  it("while the user has control, browser tools on that profile wait and are not run; other tools go on", async () => {
    let gate = () => {};
    const held = new Promise<void>((r) => (gate = r));
    model.use(async (_b, n) => {
      if (n === 1) {
        await held;
        // Planned on the page before the user took it: one by name (any case), one by id.
        return { calls: [{ name: "list_profiles", args: {} }, { name: "browser_click", args: { profile: "shop a", ref: "e7" } }, { name: "browser_click", args: { profile: "p1", ref: "e8" } }] };
      }
      if (n === 2) return { calls: [{ name: "browser_click", args: { profile: "p1", ref: "e1" } }] };
      return { text: "done" };
    });
    const run = start("t2");
    await until(() => model.seen.length === 1, "the request");
    assert.deepEqual(agent.control({ session: "t2", op: "hold", hold: HOLD }), { ok: true });
    gate();
    await until(() => calls.length === 1, "list_profiles");
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(calls.map((c) => c.name), ["list_profiles"], "the click waits");
    agent.control({ session: "t2", op: "return", hold: HOLD, note: "logged in" });
    const r = await run;
    assert.equal(r.stop, "done");
    assert.deepEqual(calls.map((c) => [c.name, c.input]), [
      ["list_profiles", {}],
      ["browser_snapshot", { profile: "p1" }],
      ["browser_click", { profile: "p1", ref: "e1" }],
    ], "the waiting clicks never ran; the next turn's click did");
    const [list, first, second] = toolMessages(model.seen[1]);
    assert.equal(list, "ok");
    assert.equal(first, 'The user took control of "Shop A" while you were working and has given it back. Your browser_click call was not run: the page may have changed, so decide again from the page below.\nNote from the user: logged in\nCurrent page:\n- heading "Welcome back" [ref=e1]');
    assert.match(second, /^Error: Not run: the user had control of "Shop A" just before/);
  });

  it("the app can say a profile is held (a take-over the run did not know of): the call waits the same way", async () => {
    app = (name) =>
      name === "browser_click" && !calls.some((c) => c.name === "browser_snapshot")
        ? { content: [{ type: "text", text: 'The user has control of "Shop A".' }], isError: true, hold: HOLD }
        : { content: [{ type: "text", text: "page" }] };
    model.use((_b, n) => (n === 1 ? { calls: [{ name: "browser_click", args: { profile: "Shop A", ref: "e2" } }] } : { text: "done" }));
    const run = start("t3");
    await until(() => calls.length === 1, "the click to reach the app");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(model.seen.length, 1);
    agent.control({ session: "t3", op: "return", hold: HOLD, closed: true });
    await run;
    assert.deepEqual(calls.map((c) => c.name), ["browser_click"], "no snapshot of a closed browser");
    assert.equal(toolMessages(model.seen[1])[0], 'The user closed the browser of "Shop A" while they had control of it. Your browser_click call was not run. Open the profile again with start_profile if you still need it.\nThe user left no note.');
  });

  it("a note left while the model was not using the profile reaches it before the turn ends", async () => {
    let gate = () => {};
    const back = new Promise<void>((r) => (gate = r));
    model.use(async (_b, n) => {
      if (n === 1) {
        await back;
        return { text: "All done." };
      }
      return { text: "Noted." };
    });
    const run = start("t4");
    await until(() => model.seen.length === 1, "the request");
    agent.control({ session: "t4", op: "hold", hold: HOLD });
    agent.control({ session: "t4", op: "return", hold: HOLD, note: "Do not use the saved card" });
    gate();
    const r = await run;
    assert.equal(r.finalText, "Noted.");
    const msgs = model.seen[1].messages as Record<string, unknown>[];
    assert.deepEqual(msgs.at(-1), { role: "user", content: '[From Camou Manager]\nThe user had control of "Shop A" and gave it back with this note: Do not use the saved card\nTake a new snapshot before you act on that profile again.' });
    assert.equal(model.seen.length, 2, "told once");
  });

  it("Stop ends a run that waits for the user to give a profile back", async () => {
    model.use(() => ({ calls: [{ name: "browser_click", args: { profile: "p1", ref: "e1" } }] }));
    const run = start("t5");
    agent.control({ session: "t5", op: "hold", hold: HOLD });
    await until(() => model.seen.length === 1, "the request");
    await new Promise((r) => setTimeout(r, 50));
    agent.cancel({ session: "t5" });
    const r = await run;
    assert.equal(r.stop, "cancelled");
    assert.deepEqual(calls, []);
    assert.deepEqual(agent.control({ session: "t5", op: "return", hold: HOLD }), { ok: false }, "the run is gone");
  });

  it("control messages are checked", () => {
    assert.deepEqual(agent.control({ session: "nobody", op: "hold", hold: HOLD }), { ok: false });
  });
});

describe("agent: ask_user with Claude", () => {
  let n = 0;
  const seen: Record<string, unknown>[] = [];
  const s = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push(JSON.parse(raw));
      n++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (e: Record<string, unknown>) => res.write(`event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`);
      ev({ type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: "claude-haiku-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      if (n === 1) {
        ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_q", name: "ask_user", input: {} } });
        ev({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"question":"Mã OTP là gì?"}' } });
        ev({ type: "content_block_stop", index: 0 });
        ev({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } });
      } else {
        ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Đã nhập mã." } });
        ev({ type: "content_block_stop", index: 0 });
        ev({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } });
      }
      ev({ type: "message_stop" });
      res.end();
    });
  });
  before(() => new Promise<void>((r) => s.listen(0, "127.0.0.1", r)));
  after(() => s.close());

  it("answers the tool_use with the user's words", async () => {
    const run = agent.run({
      session: "c1",
      provider: { kind: "anthropic", apiKey: "sk-test", baseUrl: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, model: "claude-haiku-4-5" },
      system: "SYS",
      messages: [{ role: "user", content: [{ type: "text", text: "Đăng nhập" }] }],
      tools: TOOLS,
    });
    await until(() => {
      try {
        return agent.answer({ session: "c1", id: "toolu_q", answer: "482913" }).ok;
      } catch {
        return false;
      }
    }, "the question", 60_000);
    const r = await run;
    assert.equal(r.finalText, "Đã nhập mã.");
    const result = ((seen[1].messages as { content: Record<string, unknown>[] }[])[2].content[0]) as { type: string; tool_use_id: string; content: { text: string }[] };
    assert.deepEqual([result.type, result.tool_use_id, result.content[0].text], ["tool_result", "toolu_q", "The user answered: 482913"]);
  });
});
