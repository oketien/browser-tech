import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import * as agent from "../agent.js";

/** A stand-in for an LLM endpoint: records each request, answers from a script. */
function server(answer: (body: Record<string, unknown>, n: number, req: IncomingMessage, res: ServerResponse) => void) {
  const seen: { body: Record<string, unknown>; headers: IncomingMessage["headers"]; url: string }[] = [];
  const s = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      seen.push({ body, headers: req.headers, url: req.url ?? "" });
      answer(body, seen.length, req, res);
    });
  });
  return { s, seen, url: () => `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
}

function sse(res: ServerResponse, events: Record<string, unknown>[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write(`event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

const start = (model: string) => ({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 } } });

describe("agent: Claude", () => {
  const calls: { name: string; input: unknown }[] = [];
  const claude = server((_body, n, _req, res) => {
    if (n === 1) {
      sse(res, [
        start("claude-opus-5-5"),
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Need the page." } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG1" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Mở trang." } },
        { type: "content_block_stop", index: 1 },
        { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "browser_snapshot", input: {} } },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"prof' } },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: 'ile":"A"}' } },
        { type: "content_block_stop", index: 2 },
        { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 30 } },
        { type: "message_stop" },
      ]);
    } else {
      sse(res, [
        start("claude-opus-5-5"),
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Xong: có 3 sản phẩm." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 12 } },
        { type: "message_stop" },
      ]);
    }
  });

  before(async () => {
    await new Promise<void>((r) => claude.s.listen(0, "127.0.0.1", r));
    process.env.ANTHROPIC_BASE_URL = claude.url();
    agent.setToolRunner(async (_s, _id, name, input) => {
      calls.push({ name, input });
      return { content: [{ type: "text", text: "- heading \"Sản phẩm\" [ref=e1]" }, { type: "image", data: "AAAA", mimeType: "image/jpeg" }] };
    });
  });
  after(() => {
    delete process.env.ANTHROPIC_BASE_URL;
    claude.s.close();
  });

  it("runs the loop: streams, calls tools through the app, sends everything back unchanged", async () => {
    const r = await agent.run({
      session: "c1",
      // No baseUrl: the default path, which the SDK points at ANTHROPIC_BASE_URL (the stand-in).
      provider: { kind: "anthropic", apiKey: "sk-test", model: "claude-opus-5-5", effort: "medium" },
      system: "SYS",
      messages: [{ role: "user", content: [{ type: "text", text: "Đếm sản phẩm" }] }],
      tools: [{ name: "browser_snapshot", description: "Read the page", input_schema: { type: "object", properties: { profile: { type: "string" } }, required: ["profile"] } }],
    });
    assert.equal(r.stop, "done");
    assert.equal(r.finalText, "Xong: có 3 sản phẩm.");
    assert.deepEqual(calls, [{ name: "browser_snapshot", input: { profile: "A" } }]);
    assert.deepEqual(r.usage, { input: 200, output: 42, cacheRead: 80, cacheWrite: 20 });

    const [first, second] = claude.seen;
    assert.match(first.url, /^\/v1\/messages(\?beta=true)?$/);
    assert.ok(first.headers["x-api-key"] === "sk-test" || first.headers.authorization === "Bearer sk-test", JSON.stringify(first.headers));
    assert.match(String(first.headers["anthropic-beta"]), /server-side-fallback-2026-07-01/);
    assert.equal(first.body.model, "claude-opus-5-5");
    assert.equal(first.body.stream, true);
    assert.equal(first.body.fallbacks, "default");
    assert.deepEqual(first.body.thinking, { type: "adaptive", display: "summarized" });
    assert.deepEqual(first.body.output_config, { effort: "medium" });
    assert.deepEqual(first.body.cache_control, { type: "ephemeral" });
    assert.equal(first.body.temperature, undefined);
    assert.equal(first.body.tool_choice, undefined);
    assert.equal((first.body.tools as { eager_input_streaming?: boolean }[])[0].eager_input_streaming, true);

    // The second request is the first one plus the turn: thinking with its signature, then the tool result.
    const msgs = second.body.messages as { role: string; content: Record<string, unknown>[] }[];
    assert.equal(msgs.length, 3);
    assert.deepEqual(msgs[0], (first.body.messages as unknown[])[0]);
    assert.equal(msgs[1].content[0].type, "thinking");
    assert.equal(msgs[1].content[0].signature, "SIG1");
    assert.equal(msgs[1].content[2].type, "tool_use");
    assert.deepEqual(msgs[1].content[2].input, { profile: "A" });
    const result = msgs[2].content[0] as { type: string; tool_use_id: string; content: Record<string, unknown>[] };
    assert.equal(result.type, "tool_result");
    assert.equal(result.tool_use_id, "toolu_1");
    assert.deepEqual(result.content[1], { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } });
    assert.equal((r.messages as unknown[]).length, 4);
  });

  it("knows which models take what", () => {
    assert.equal(agent.modernClaude("claude-opus-5-5"), true);
    assert.equal(agent.modernClaude("claude-opus-4-6"), true);
    assert.equal(agent.modernClaude("claude-fable-5-2"), true);
    assert.equal(agent.modernClaude("claude-haiku-4-5"), false);
    assert.equal(agent.modernClaude("claude-sonnet-4-5-20250929"), false);
    assert.equal(agent.takesFallbacks("claude-opus-5-5"), true);
    assert.equal(agent.takesFallbacks("claude-sonnet-5-5"), true);
    assert.equal(agent.takesFallbacks("claude-opus-4-8"), false);
    assert.equal(agent.takesFallbacks("claude-haiku-5-5"), false);
  });

  it("drops thinking and tool calls written before a fallback switch", () => {
    const out = agent.echoable([
      { type: "thinking", thinking: "a", signature: "s" },
      { type: "text", text: "partial" },
      { type: "tool_use", id: "t0", name: "x", input: {} },
      { type: "fallback", from: { model: "a" }, to: { model: "b" } },
      { type: "thinking", thinking: "b", signature: "s2" },
      { type: "tool_use", id: "t1", name: "y", input: {} },
    ]);
    assert.deepEqual(out.map((b) => b.type), ["text", "fallback", "thinking", "tool_use"]);
    const plain = [{ type: "text", text: "x" }];
    assert.equal(agent.echoable(plain), plain);
  });

  it("refuses to start without a key or a model", async () => {
    await assert.rejects(agent.run({ session: "c2", provider: { kind: "anthropic", apiKey: "", model: "claude-opus-5-5" } }), /API key/);
    await assert.rejects(agent.run({ session: "c2", provider: { kind: "anthropic", apiKey: "k", model: "" } }), /model/);
  });
});

describe("agent: OpenAI-compatible", () => {
  const openai = server((body, n, _req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    if (n === 1) {
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Đang xem." } }] });
      chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "browser_get_text", arguments: '{"pro' } }] } }] });
      chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'file":"B"}' } }] } }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      chunk({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 9 } });
    } else {
      assert.ok(body.messages);
      chunk({ choices: [{ index: 0, delta: { content: "Trang có 2 dòng." }, finish_reason: "stop" }] });
    }
    res.end("data: [DONE]\n\n");
  });
  before(async () => {
    await new Promise<void>((r) => openai.s.listen(0, "127.0.0.1", r));
    agent.setToolRunner(async () => ({ content: [{ type: "text", text: "dòng 1\ndòng 2" }, { type: "image", data: "BBBB", mimeType: "image/jpeg" }] }));
  });
  after(() => openai.s.close());

  it("runs the loop with function calls, tool messages and pictures as the user's", async () => {
    const r = await agent.run({
      session: "o1",
      provider: { kind: "openai", apiKey: "", baseUrl: `${openai.url()}/v1/`, model: "qwen3" },
      system: "SYS",
      messages: [{ role: "user", content: "Đọc trang" }],
      tools: [{ name: "browser_get_text", description: "Read text", input_schema: { type: "object", properties: {} } }],
    });
    assert.equal(r.stop, "done");
    assert.equal(r.finalText, "Trang có 2 dòng.");
    assert.deepEqual(r.usage, { input: 50, output: 9, cacheRead: 0, cacheWrite: 0 });
    const [first, second] = openai.seen;
    assert.equal(first.url, "/v1/chat/completions");
    assert.equal(first.headers.authorization, undefined);
    assert.deepEqual((first.body.messages as unknown[])[0], { role: "system", content: "SYS" });
    assert.deepEqual((first.body.tools as unknown[])[0], { type: "function", function: { name: "browser_get_text", description: "Read text", parameters: { type: "object", properties: {} } } });
    const msgs = second.body.messages as Record<string, unknown>[];
    assert.equal(msgs[2].role, "assistant");
    assert.deepEqual((msgs[2].tool_calls as { function: unknown }[])[0].function, { name: "browser_get_text", arguments: '{"profile":"B"}' });
    assert.deepEqual(msgs[3], { role: "tool", tool_call_id: "call_a", content: "dòng 1\ndòng 2" });
    assert.equal(msgs[4].role, "user");
    assert.deepEqual((msgs[4].content as Record<string, unknown>[])[1], { type: "image_url", image_url: { url: "data:image/jpeg;base64,BBBB" } });
  });

  it("reads event streams split anywhere", async () => {
    const text = 'data: {"a":1}\n\n: keep-alive\n\ndata: {"b":\n';
    const parts = [text.slice(0, 7), text.slice(7)];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(new TextEncoder().encode(p));
        c.enqueue(new TextEncoder().encode('data: {"c":3}\ndata: [DONE]\n'));
        c.close();
      },
    });
    const got: unknown[] = [];
    for await (const o of agent.sseJson(body)) got.push(o);
    assert.deepEqual(got, [{ a: 1 }, { c: 3 }]);
  });
});

describe("agent: Stop while a tool runs", () => {
  // The model asks for one long tool, then (if asked again) would answer; Stop must not wait for the tool.
  const model = server((_body, _n, _req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_w", type: "function", function: { name: "browser_wait", arguments: '{"seconds":20}' } }] } }] });
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    res.end("data: [DONE]\n\n");
  });
  let toolEnded = false;
  before(async () => {
    await new Promise<void>((r) => model.s.listen(0, "127.0.0.1", r));
    agent.setToolRunner(async () => {
      await new Promise((r) => setTimeout(r, 3_000));
      toolEnded = true;
      return { content: [{ type: "text", text: "waited" }] };
    });
  });
  after(() => model.s.close());

  it("ends the run at once, the cut tool answered as stopped", async () => {
    const run = agent.run({
      session: "w1",
      provider: { kind: "openai", apiKey: "", baseUrl: `${model.url()}/v1`, model: "m" },
      messages: [{ role: "user", content: "wait" }],
      tools: [{ name: "browser_wait", description: "Wait", input_schema: { type: "object", properties: {} } }],
    });
    // Let the tool start, then stop.
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    assert.deepEqual(agent.cancel({ session: "w1" }), { cancelled: true });
    const r = await run;
    assert.ok(Date.now() - t0 < 1_000, `stopped in ${Date.now() - t0} ms`);
    assert.equal(toolEnded, false, "the run did not wait for the tool");
    assert.equal(r.stop, "cancelled");
    assert.equal(model.seen.length, 1, "no new request after Stop");
    const msgs = r.messages as Record<string, unknown>[];
    assert.deepEqual(msgs.at(-1), { role: "tool", tool_call_id: "call_w", content: `Error: ${agent.STOPPED_TOOL}` });
    // The chat can work again right away.
    assert.deepEqual(agent.cancel({ session: "w1" }), { cancelled: false });
  });
});
