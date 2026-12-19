/**
 * The AI agent (81): its settings, chats and their live log; notices for
 * scheduled tasks.
 */
import { invoke } from "@tauri-apps/api/core";

export type Provider = "anthropic" | "openai";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AgentSettings {
  provider: Provider;
  anthropicModel: string;
  effort: Effort;
  openaiBaseUrl: string;
  openaiModel: string;
  maxSteps: number;
  anthropicKeySet: boolean;
  anthropicKeyHint: string | null;
  openaiKeySet: boolean;
  openaiKeyHint: string | null;
}

/** What the settings form sends: a key only when typed in. */
export interface AgentSettingsInput {
  provider?: Provider;
  anthropicKey?: string;
  clearAnthropicKey?: boolean;
  anthropicModel?: string;
  effort?: Effort;
  openaiKey?: string;
  clearOpenaiKey?: boolean;
  openaiBaseUrl?: string;
  openaiModel?: string;
  maxSteps?: number;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type EntryKind = "user" | "text" | "thinking" | "tool" | "notice" | "stopped" | "error";

export interface Entry {
  kind: EntryKind;
  text: string;
  at: string | null;
  tool?: string | null;
  callId?: string | null;
  input?: unknown;
  ok?: boolean | null;
  ms?: number | null;
  image?: string | null;
}

export type ChatState = "idle" | "running" | "error";

export interface ChatInfo {
  id: string;
  title: string;
  updatedAt: string | null;
  state: ChatState;
  taskId: string | null;
  taskName: string | null;
  model: string;
}

export interface Chat extends ChatInfo {
  createdAt: string | null;
  provider: string;
  profiles: string[] | null;
  log: Entry[];
  usage: Usage;
  error: string | null;
  result: string;
  outputTable: string | null;
  turns: number;
}

/** What the app sends as a chat goes. */
export type ChatEvent =
  | { chatId: string; op: "entry"; index: number; entry: Entry }
  | { chatId: string; op: "update"; index: number; entry: Entry }
  | { chatId: string; op: "delta"; index: number; delta: string }
  | { chatId: string; op: "state"; state: ChatState; usage?: Usage; error?: string | null; title?: string; model?: string }
  | { chatId: string; op: "usage"; usage: Usage; model: string };

/** Applies one event to a chat held by the window. */
export function applyEvent(c: Chat, e: ChatEvent): Chat {
  switch (e.op) {
    case "entry":
    case "update": {
      const log = c.log.slice();
      log[e.index] = { ...(log[e.index] ?? {}), ...e.entry };
      return { ...c, log };
    }
    case "delta": {
      const log = c.log.slice();
      const cur = log[e.index];
      if (cur) log[e.index] = { ...cur, text: (cur.text ?? "") + e.delta };
      return { ...c, log };
    }
    case "state":
      return { ...c, state: e.state, usage: e.usage ?? c.usage, error: e.error ?? null, title: e.title ?? c.title, model: e.model ?? c.model };
    case "usage":
      return c;
  }
}

export const MODELS = [
  { value: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { value: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  { value: "claude-fable-5-2", label: "Claude Fable 5.2" },
];

export interface Notify {
  kind: "" | "slack" | "discord" | "telegram" | "webhook";
  url: string;
  token: string;
  chatId: string;
  when: "always" | "failure";
}

export const NO_NOTIFY: Notify = { kind: "", url: "", token: "", chatId: "", when: "always" };

export interface AgentTask {
  prompt: string;
  profileIds: string[];
  groupIds: string[];
  tags: string[];
  outputTable: string;
}

export const NEW_AGENT_TASK: AgentTask = { prompt: "", profileIds: [], groupIds: [], tags: [], outputTable: "" };

export const agentApi = {
  settings: () => invoke<AgentSettings>("agent_settings_get"),
  saveSettings: (input: AgentSettingsInput) => invoke<AgentSettings>("agent_settings_save", { input }),
  check: (input: AgentSettingsInput) => invoke<{ ok: boolean; models: string[] }>("agent_check", { input }),
  chats: () => invoke<ChatInfo[]>("agent_chats"),
  chat: (id: string) => invoke<Chat>("agent_chat_get", { id }),
  newChat: (profiles: string[] | null, title?: string) => invoke<Chat>("agent_chat_new", { title: title ?? null, profiles }),
  updateChat: (id: string, input: { title?: string; profiles?: string[] | null }) => invoke<Chat>("agent_chat_update", { id, input }),
  deleteChat: (id: string) => invoke<void>("agent_chat_delete", { id }),
  send: (id: string, text: string) => invoke<void>("agent_send", { id, text }),
  stop: (id: string) => invoke<void>("agent_stop", { id }),
  testNotice: (notify: Notify) => invoke<void>("task_test_notice", { notify }),
  mcpCommand: () => invoke<{ command: string | null; args: string[] }>("mcp_command"),
};
