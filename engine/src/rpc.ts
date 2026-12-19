/**
 * JSON-RPC over stdio, one JSON object per line.
 *
 * Requests:      {"id": 1, "method": "x.y", "params": {...}}
 * Responses:     {"id": 1, "result": ...} or {"id": 1, "error": {"message": "...", "code": "..."}}
 * Notifications: {"method": "event", "params": {...}} and {"method": "log", "params": {"level", "message"}}
 *
 * stdout carries the protocol only. Anything else that writes to stdout (a
 * library's progress print) is sent to stderr instead, so it cannot corrupt a
 * message; the app logs stderr.
 */
import { createInterface } from "node:readline";
import { RpcError } from "./errors.js";

type Handler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

const protocolWrite = process.stdout.write.bind(process.stdout);
let serving = false;

/** From now on stdout carries the protocol only; everyone else's output goes to stderr. */
function claimStdout(): void {
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) =>
    (process.stderr.write as (...a: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
}

function send(message: unknown): void {
  // Outside the engine process (tests import modules directly) there is no peer.
  if (serving) protocolWrite(`${JSON.stringify(message)}\n`);
}

export { RpcError } from "./errors.js";

export function notify(params: Record<string, unknown>): void {
  send({ method: "event", params });
}

export function log(level: "error" | "warn" | "info" | "debug", message: string): void {
  send({ method: "log", params: { level, message } });
}

/* Calls the other way: the engine asks the app (an agent's tool call). */
let nextCall = 1;
const hostWaiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

/** Asks the app to do something and waits for its answer. */
export function hostCall(name: string, params: Record<string, unknown>, timeoutMs = 15 * 60_000): Promise<unknown> {
  if (!serving) return Promise.reject(new RpcError("no app to ask", "no_host"));
  const call = nextCall++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      hostWaiting.delete(call);
      reject(new RpcError(`the app did not answer ${name}`, "timeout"));
    }, timeoutMs);
    hostWaiting.set(call, { resolve, reject, timer });
    send({ method: "host", params: { call, name, params } });
  });
}

function hostReply(p: Record<string, unknown>) {
  const w = hostWaiting.get(Number(p.call));
  if (!w) return;
  hostWaiting.delete(Number(p.call));
  clearTimeout(w.timer);
  const err = p.error as { message?: string; code?: string } | undefined;
  if (err) w.reject(new RpcError(err.message ?? "the app could not do it", err.code ?? "error"));
  else w.resolve(p.result);
}

export function serve(handlers: Record<string, Handler>): void {
  serving = true;
  claimStdout();
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let request: { id?: number | string; method?: string; params?: Record<string, unknown> };
    try {
      request = JSON.parse(line);
    } catch {
      log("warn", `unreadable request: ${line.slice(0, 200)}`);
      return;
    }
    const { id, method, params } = request;
    if (method === "host.reply") {
      hostReply(params ?? {});
      return;
    }
    const handler = method ? handlers[method] : undefined;
    if (!handler) {
      if (id !== undefined) send({ id, error: { message: `unknown method ${method}`, code: "unknown_method" } });
      return;
    }
    Promise.resolve()
      .then(() => handler(params ?? {}))
      .then(
        (result) => id !== undefined && send({ id, result: result ?? null }),
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          const code = err instanceof RpcError ? err.code : (err as { name?: string })?.name ?? "error";
          log("debug", `${method} failed: ${err instanceof Error ? (err.stack ?? message) : message}`);
          if (id !== undefined) send({ id, error: { message, code } });
        },
      );
  });
  // The app closed our stdin: it is gone or wants us gone.
  rl.on("close", () => process.exit(0));
}
