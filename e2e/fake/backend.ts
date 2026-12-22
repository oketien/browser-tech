// A stand-in for the Rust side and the engine, for the UI tests. It runs in the
// page before the app (Playwright's addInitScript): Tauri's own mocks answer
// invoke() and events, and the handlers below keep a small state in memory.
// A command without a handler answers null and is listed in `unhandled`, so a
// test can tell when the app asks for something the fake does not know.

import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { handlers, type Ctx } from "./handlers";
import { initialState, type FakeOptions, type State } from "./state";

declare global {
  interface Window {
    __FAKE_OPTIONS__?: FakeOptions;
    __fake: Fake;
  }
}

export interface Call {
  cmd: string;
  args: Record<string, unknown>;
}

export interface Fake {
  state: State;
  calls: Call[];
  unhandled: string[];
  /** Send an event to the app, as the Rust side would. */
  emit: (event: string, payload: unknown) => Promise<void>;
  /** Make a command fail with this message (once, or for good). */
  failNext: (cmd: string, message: string) => void;
  failures: Map<string, string>;
}

const state = initialState(window.__FAKE_OPTIONS__ ?? {});
const fake: Fake = {
  state,
  calls: [],
  unhandled: [],
  failures: new Map(),
  failNext: (cmd, message) => void fake.failures.set(cmd, message),
  emit: async (event, payload) => {
    await window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event, payload });
  },
};
window.__fake = fake;

const ctx: Ctx = {
  state,
  emit: (event, payload) => void fake.emit(event, payload),
};

mockWindows("main");
mockIPC(
  async (cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    fake.calls.push({ cmd, args: a });
    const failure = fake.failures.get(cmd);
    if (failure !== undefined) {
      fake.failures.delete(cmd);
      throw failure;
    }
    // The engine's calls go through one command: route them by method.
    const key = cmd === "engine_call" ? `engine:${String(a.method)}` : cmd;
    const handler = handlers[key];
    if (!handler) {
      if (!fake.unhandled.includes(key)) fake.unhandled.push(key);
      return null;
    }
    const value = await handler(cmd === "engine_call" ? ((a.params ?? {}) as Record<string, unknown>) : a, ctx);
    // Like the real IPC, hand back a copy: the app must not share our state.
    return value === undefined ? null : JSON.parse(JSON.stringify(value));
  },
  { shouldMockEvents: true },
);

declare global {
  interface Window {
    __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
  }
}
