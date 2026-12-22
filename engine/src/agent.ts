/**
 * The app's AI agent (81): a chat model that works the app through tools.
 *
 * The loop runs here, with Anthropic's SDK for Claude or a plain
 * OpenAI-compatible endpoint (a local model, another provider). The tools
 * themselves live in the app (src-tauri/src/automation/tools.rs, shared with
 * the MCP server): each call goes to the app through hostCall("tool"), and
 * the app checks the input, runs it and logs it for the window.
 *
 * Text and thinking stream to the window as "agent" events while the model
 * writes. The conversation is the provider's own message list, kept by the
 * app between turns and only ever added to, never edited.
 */
import type Anthropic from "@anthropic-ai/sdk";

/** Anthropic's SDK, loaded the first time Claude is used: it is slow to load, and most runs of the engine never need it. */
let sdkLoad: Promise<typeof Anthropic> | null = null;
function sdk(): Promise<typeof Anthropic> {
  sdkLoad ??= import("@anthropic-ai/sdk").then((m) => m.default);
  return sdkLoad;
}
import { hostCall, notify, RpcError } from "./rpc.js";

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface Provider {
  kind: "anthropic" | "openai";
  apiKey: string;
  baseUrl?: string;
  model: string;
  /** low, medium, high, xhigh or max (Claude models that take it). */
  effort?: string;
  maxTokens?: number;
}

export interface RunParams {
  session: string;
  provider: Provider;
  system: string;
  messages: unknown[];
  tools: ToolDef[];
  maxSteps?: number;
}

interface ToolOutput {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RunResult {
  messages: unknown[];
  /** done, cancelled, max_steps, refusal or error. */
  stop: string;
  error?: string;
  steps: number;
  usage: Usage;
  /** The last thing the model said: a task's result. */
  finalText: string;
  model: string;
}

const running = new Map<string, AbortController>();

function emit(session: string, op: string, extra: Record<string, unknown> = {}) {
  notify({ type: "agent", session, op, ...extra });
}

export function cancel(p: { session?: unknown }) {
  const c = running.get(String(p.session));
  if (!c) return { cancelled: false };
  c.abort();
  return { cancelled: true };
}

function provider(p: unknown): Provider {
  const v = (p ?? {}) as Record<string, unknown>;
  const kind = v.kind === "openai" ? "openai" : "anthropic";
  const model = typeof v.model === "string" ? v.model.trim() : "";
  if (!model) throw new RpcError("pick a model in the agent's settings", "no_model");
  const apiKey = typeof v.apiKey === "string" ? v.apiKey.trim() : "";
  if (kind === "anthropic" && !apiKey) throw new RpcError("add an Anthropic API key in the agent's settings", "no_key");
  const baseUrl = typeof v.baseUrl === "string" && v.baseUrl.trim() ? v.baseUrl.trim().replace(/\/+$/, "") : undefined;
  if (kind === "openai" && !baseUrl) throw new RpcError("give the endpoint's address (base URL) in the agent's settings", "bad_request");
  return { kind, apiKey, baseUrl, model, effort: typeof v.effort === "string" ? v.effort : undefined, maxTokens: Number(v.maxTokens) || undefined };
}

export async function run(p: Record<string, unknown>): Promise<RunResult> {
  const params: RunParams = {
    session: String(p.session ?? ""),
    provider: provider(p.provider),
    system: typeof p.system === "string" ? p.system : "",
    messages: Array.isArray(p.messages) ? [...p.messages] : [],
    tools: Array.isArray(p.tools) ? (p.tools as ToolDef[]) : [],
    maxSteps: Math.min(Math.max(Number(p.maxSteps) || 40, 1), 500),
  };
  if (!params.session) throw new RpcError("session is required", "bad_request");
  if (running.has(params.session)) throw new RpcError("this chat is already working", "agent_busy");
  const controller = new AbortController();
  running.set(params.session, controller);
  try {
    return params.provider.kind === "anthropic" ? await runClaude(params, controller.signal) : await runOpenAi(params, controller.signal);
  } finally {
    running.delete(params.session);
  }
}

type ToolRunner = (session: string, id: string, name: string, input: unknown) => Promise<unknown>;
let toolRunner: ToolRunner = (session, id, name, input) => hostCall("tool", { session, id, name, input });

/** Tests run tools without the app. */
export function setToolRunner(f: ToolRunner) {
  toolRunner = f;
}

/** What a tool call cut short by Stop answers (the next request needs an answer for every call). */
export const STOPPED_TOOL = "Stopped: the user stopped the agent while this tool ran.";

/**
 * Runs one tool through the app. Never throws: a failure is a result the model reads.
 * Stop does not wait for the tool: a wait or a recipe run can take minutes. The
 * app cancels the work behind it when it is told to stop (agent::stop).
 */
async function callTool(session: string, id: string, name: string, input: unknown, signal: AbortSignal): Promise<ToolOutput> {
  const stopped: ToolOutput = { content: [{ type: "text", text: STOPPED_TOOL }], isError: true };
  if (signal.aborted) return stopped;
  const work = (async (): Promise<ToolOutput> => {
    try {
      const out = (await toolRunner(session, id, name, input)) as ToolOutput;
      return { content: Array.isArray(out?.content) ? out.content : [{ type: "text", text: "(no output)" }], isError: out?.isError === true };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
  })();
  let onAbort = () => {};
  const abort = new Promise<ToolOutput>((resolve) => {
    onAbort = () => resolve(stopped);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, abort]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function newUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/* ------------------------------------------------------------ Claude */

/** Claude 4.6 and later (Fable and Mythos too) take adaptive thinking and effort; older ones neither. */
export function modernClaude(model: string): boolean {
  if (/claude-(fable|mythos)/.test(model)) return true;
  const m = /claude-(?:opus|sonnet|haiku)-(\d+)(?:-(\d+))?/.exec(model);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = m[2] && m[2].length <= 2 ? Number(m[2]) : 0;
  return major > 4 || (major === 4 && minor >= 6);
}

/** Models with server-side fallback on a refusal ("default" picks the target per category). */
export function takesFallbacks(model: string): boolean {
  return /^claude-(fable-5-[12]|opus-5-5|opus-5|sonnet-5-5)$/.test(model);
}

type Block = { type: string; [k: string]: unknown };

/**
 * A turn that fell back to another model mid-output goes back without the
 * thinking and tool calls written before the last switch point; the
 * `fallback` block stays where it was, since the API checks thinking around it.
 */
export function echoable(content: Block[]): Block[] {
  const last = content.map((b) => b.type).lastIndexOf("fallback");
  if (last < 0) return content;
  return content.filter((b, i) => i >= last || b.type === "text" || b.type === "fallback");
}

async function runClaude(p: RunParams, signal: AbortSignal): Promise<RunResult> {
  const { provider: pr } = p;
  const A = await sdk();
  const client = new A({ apiKey: pr.apiKey, baseURL: pr.baseUrl, maxRetries: 2 });
  const modern = modernClaude(pr.model);
  const fallbacks = takesFallbacks(pr.model) && !pr.baseUrl;
  // Streamed with client tools: tool input streams as written; the app checks
  // each input against its schema before running it.
  const tools = p.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema as Anthropic.Beta.BetaTool.InputSchema, eager_input_streaming: true }));
  const messages = p.messages as Anthropic.Beta.BetaMessageParam[];
  const usage = newUsage();
  let finalText = "";
  let model = pr.model;
  let retries = 0;

  for (let step = 1; step <= (p.maxSteps ?? 40); step++) {
    if (signal.aborted) return { messages, stop: "cancelled", steps: step - 1, usage, finalText, model };
    emit(p.session, "step", { step });
    const stream = client.beta.messages.stream(
      {
        model: pr.model,
        max_tokens: pr.maxTokens ?? 64000,
        system: p.system,
        tools,
        messages,
        // Caches the conversation so far: each step re-sends all of it.
        cache_control: { type: "ephemeral" },
        ...(modern ? { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: (pr.effort as "low" | "medium" | "high" | "xhigh" | "max" | undefined) ?? "high" } } : {}),
        ...(fallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {}),
      },
      { signal },
    );
    let message: Anthropic.Beta.BetaMessage;
    try {
      for await (const ev of stream) {
        if (ev.type === "content_block_start") {
          const b = ev.content_block as unknown as Block;
          if (b.type === "fallback") emit(p.session, "notice", { text: `fallback: ${String((b.from as { model?: string })?.model)} → ${String((b.to as { model?: string })?.model)}` });
          else if (b.type === "text" || b.type === "thinking") emit(p.session, "block", { kind: b.type });
        } else if (ev.type === "content_block_delta") {
          if (ev.delta.type === "text_delta") emit(p.session, "text", { delta: ev.delta.text });
          else if (ev.delta.type === "thinking_delta") emit(p.session, "thinking", { delta: ev.delta.thinking });
        }
      }
      message = await stream.finalMessage();
      retries = 0;
    } catch (err) {
      if (signal.aborted || err instanceof A.APIUserAbortError) return { messages, stop: "cancelled", steps: step, usage, finalText, model };
      // A dropped connection or tool input that could not be parsed: send the turn again.
      const again = (err instanceof A.APIConnectionError || !(err instanceof A.APIError)) && retries++ < 2;
      if (again) {
        emit(p.session, "notice", { text: "connection dropped; trying the step again" });
        step--;
        continue;
      }
      return { messages, stop: "error", error: describeError(A, err), steps: step, usage, finalText, model };
    }
    model = message.model;
    usage.input += message.usage.input_tokens ?? 0;
    usage.output += message.usage.output_tokens ?? 0;
    usage.cacheRead += message.usage.cache_read_input_tokens ?? 0;
    usage.cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
    emit(p.session, "usage", { usage, model });

    if (message.stop_reason === "refusal") {
      // The partial answer is dropped; the model declined this request.
      return { messages, stop: "refusal", error: message.stop_details?.explanation ?? undefined, steps: step, usage, finalText, model };
    }
    const content = echoable(message.content as unknown as Block[]) as unknown as Anthropic.Beta.BetaContentBlockParam[];
    if (message.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content });
      continue;
    }
    const text = content.filter((b): b is Anthropic.Beta.BetaTextBlockParam => b.type === "text").map((b) => b.text).join("\n").trim();
    if (text) finalText = text;
    const calls = content.filter((b): b is Anthropic.Beta.BetaToolUseBlockParam => b.type === "tool_use");
    if (calls.length && message.stop_reason === "max_tokens") {
      return { messages, stop: "error", error: "the model's answer was cut off in the middle of a tool call (max tokens)", steps: step, usage, finalText, model };
    }
    messages.push({ role: "assistant", content });
    if (!calls.length) return { messages, stop: "done", steps: step, usage, finalText, model };

    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const call of calls) {
      if (signal.aborted) {
        // Every call gets an answer, or the next request is refused.
        results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content: "Not executed: the user stopped the agent." });
        continue;
      }
      const out = await callTool(p.session, call.id, call.name, call.input, signal);
      results.push({
        type: "tool_result",
        tool_use_id: call.id,
        is_error: out.isError || undefined,
        content: out.content.map((c) => (c.type === "image" ? { type: "image" as const, source: { type: "base64" as const, media_type: c.mimeType as "image/jpeg", data: c.data } } : { type: "text" as const, text: c.text })),
      });
    }
    messages.push({ role: "user", content: results });
    if (signal.aborted) return { messages, stop: "cancelled", steps: step, usage, finalText, model };
  }
  return { messages, stop: "max_steps", steps: p.maxSteps ?? 40, usage, finalText, model };
}

function describeError(A: typeof Anthropic, err: unknown): string {
  if (err instanceof A.AuthenticationError) return "the API key was refused (401): check it in the agent's settings";
  if (err instanceof A.PermissionDeniedError) return `the key may not use this model (403): ${err.message}`;
  if (err instanceof A.NotFoundError) return `not found (404): check the model name. ${err.message}`;
  if (err instanceof A.RateLimitError) return "rate limited (429): wait a little and try again";
  if (err instanceof A.BadRequestError) return `the request was refused (400): ${err.message}`;
  if (err instanceof A.InternalServerError) return `the provider had an error (${err.status}): try again`;
  if (err instanceof A.APIError) return `${err.status ?? ""} ${err.message}`.trim();
  return err instanceof Error ? err.message : String(err);
}

/* ------------------------------------------------------------ OpenAI-compatible */

interface OaToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** Reads a server-sent event stream as JSON objects, up to "[DONE]". */
export async function* sseJson(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, cut).replace(/\r$/, "");
      buffer = buffer.slice(cut + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        yield JSON.parse(data) as Record<string, unknown>;
      } catch {
        /* a keep-alive or a broken line */
      }
    }
  }
}

async function runOpenAi(p: RunParams, signal: AbortSignal): Promise<RunResult> {
  const { provider: pr } = p;
  const messages = p.messages as Record<string, unknown>[];
  const tools = p.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } }));
  const usage = newUsage();
  let finalText = "";
  for (let step = 1; step <= (p.maxSteps ?? 40); step++) {
    if (signal.aborted) return { messages, stop: "cancelled", steps: step - 1, usage, finalText, model: pr.model };
    emit(p.session, "step", { step });
    let res: Response;
    try {
      res = await fetch(`${pr.baseUrl}/chat/completions`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", ...(pr.apiKey ? { authorization: `Bearer ${pr.apiKey}` } : {}) },
        body: JSON.stringify({
          model: pr.model,
          messages: [{ role: "system", content: p.system }, ...messages],
          tools,
          stream: true,
          stream_options: { include_usage: true },
          ...(pr.maxTokens ? { max_tokens: pr.maxTokens } : {}),
        }),
      });
    } catch (err) {
      if (signal.aborted) return { messages, stop: "cancelled", steps: step, usage, finalText, model: pr.model };
      return { messages, stop: "error", error: `could not reach ${pr.baseUrl}: ${err instanceof Error ? err.message : String(err)}`, steps: step, usage, finalText, model: pr.model };
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      return { messages, stop: "error", error: `${res.status} ${res.statusText}: ${text.slice(0, 400)}`, steps: step, usage, finalText, model: pr.model };
    }
    let content = "";
    let finish = "";
    const calls: OaToolCall[] = [];
    try {
      let blockOpen = "";
      for await (const chunk of sseJson(res.body)) {
        const u = chunk.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
        if (u) {
          usage.input += u.prompt_tokens ?? 0;
          usage.output += u.completion_tokens ?? 0;
        }
        const choice = (chunk.choices as Record<string, unknown>[] | undefined)?.[0];
        if (!choice) continue;
        const delta = (choice.delta ?? {}) as Record<string, unknown>;
        const reasoning = (delta.reasoning_content ?? delta.reasoning) as string | undefined;
        if (typeof reasoning === "string" && reasoning) {
          if (blockOpen !== "thinking") emit(p.session, "block", { kind: (blockOpen = "thinking") });
          emit(p.session, "thinking", { delta: reasoning });
        }
        if (typeof delta.content === "string" && delta.content) {
          if (blockOpen !== "text") emit(p.session, "block", { kind: (blockOpen = "text") });
          content += delta.content;
          emit(p.session, "text", { delta: delta.content });
        }
        for (const tc of (delta.tool_calls as Record<string, unknown>[] | undefined) ?? []) {
          const i = Number(tc.index ?? 0);
          const fn = (tc.function ?? {}) as { name?: string; arguments?: string };
          calls[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
          if (typeof tc.id === "string") calls[i].id = tc.id;
          if (fn.name) calls[i].function.name += fn.name;
          if (fn.arguments) calls[i].function.arguments += fn.arguments;
        }
        if (typeof choice.finish_reason === "string") finish = choice.finish_reason;
      }
    } catch (err) {
      if (signal.aborted) return { messages, stop: "cancelled", steps: step, usage, finalText, model: pr.model };
      return { messages, stop: "error", error: err instanceof Error ? err.message : String(err), steps: step, usage, finalText, model: pr.model };
    }
    emit(p.session, "usage", { usage, model: pr.model });
    const made = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${step}_${i}` }));
    if (content.trim()) finalText = content.trim();
    messages.push({ role: "assistant", content: content || null, ...(made.length ? { tool_calls: made } : {}) });
    if (!made.length) return { messages, stop: finish === "length" ? "error" : "done", error: finish === "length" ? "the answer was cut off (max tokens)" : undefined, steps: step, usage, finalText, model: pr.model };

    const images: { name: string; data: string; mimeType: string }[] = [];
    for (const call of made) {
      if (signal.aborted) {
        messages.push({ role: "tool", tool_call_id: call.id, content: "Not executed: the user stopped the agent." });
        continue;
      }
      let input: unknown;
      try {
        input = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {};
      } catch {
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ INVALID_JSON: call.function.arguments }) });
        continue;
      }
      const out = await callTool(p.session, call.id, call.function.name, input, signal);
      const text = out.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
      for (const c of out.content) if (c.type === "image") images.push({ name: call.function.name, data: c.data, mimeType: c.mimeType });
      messages.push({ role: "tool", tool_call_id: call.id, content: `${out.isError ? "Error: " : ""}${text || (images.length ? "(image below)" : "(no output)")}` });
    }
    // Tool messages carry text only; pictures follow as the user's.
    if (images.length) {
      messages.push({ role: "user", content: images.flatMap((im) => [{ type: "text", text: `Image from ${im.name}:` }, { type: "image_url", image_url: { url: `data:${im.mimeType};base64,${im.data}` } }]) });
    }
    if (signal.aborted) return { messages, stop: "cancelled", steps: step, usage, finalText, model: pr.model };
  }
  return { messages, stop: "max_steps", steps: p.maxSteps ?? 40, usage, finalText, model: pr.model };
}

/* ------------------------------------------------------------ checks and notices */

/** Checks the key and endpoint without spending tokens: lists the models. */
export async function check(p: Record<string, unknown>) {
  const pr = provider({ ...(p.provider as object), model: (p.provider as { model?: string })?.model || "-" });
  if (pr.kind === "anthropic") {
    const A = await sdk();
    const client = new A({ apiKey: pr.apiKey, baseURL: pr.baseUrl, maxRetries: 1 });
    try {
      const page = await client.models.list({ limit: 100 });
      return { ok: true, models: page.data.map((m) => m.id) };
    } catch (err) {
      throw new RpcError(describeError(A, err), "provider");
    }
  }
  const res = await fetch(`${pr.baseUrl}/models`, { headers: pr.apiKey ? { authorization: `Bearer ${pr.apiKey}` } : {}, signal: AbortSignal.timeout(15_000) }).catch((err: unknown) => {
    throw new RpcError(`could not reach ${pr.baseUrl}: ${err instanceof Error ? err.message : String(err)}`, "network");
  });
  if (!res.ok) throw new RpcError(`${res.status} ${res.statusText}: ${(await res.text().catch(() => "")).slice(0, 300)}`, "provider");
  const body = (await res.json().catch(() => ({}))) as { data?: { id?: string }[] };
  return { ok: true, models: (body.data ?? []).map((m) => m.id).filter(Boolean) };
}

/** Posts a JSON notice (Slack, Discord, Telegram, a webhook). */
export async function post(p: { url?: unknown; body?: unknown }) {
  const url = typeof p.url === "string" ? p.url.trim() : "";
  if (!/^https?:\/\//i.test(url)) throw new RpcError("the address must start with http:// or https://", "bad_request");
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "CamouManager" },
    body: JSON.stringify(p.body ?? {}),
    signal: AbortSignal.timeout(20_000),
  }).catch((err: unknown) => {
    throw new RpcError(`could not reach the address: ${err instanceof Error ? err.message : String(err)}`, "network");
  });
  if (!res.ok) throw new RpcError(`${res.status} ${res.statusText}: ${(await res.text().catch(() => "")).slice(0, 200)}`, "http");
  return { ok: true, status: res.status };
}
