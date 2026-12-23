/**
 * The AI agent (81): its settings, chats and their live log; notices for
 * scheduled tasks; the user in its loop (questions it asks, profiles the
 * user takes over from it).
 */
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import i18n from "@/lib/i18n";
import { on } from "@/lib/ipc";
import { useApp } from "@/lib/store";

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

export type EntryKind = "user" | "text" | "thinking" | "tool" | "notice" | "stopped" | "error" | "question" | "takeover" | "handback";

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
  /** A question: answered, dismissed, timeout or cancelled. A handback: returned or closed. */
  outcome?: string | null;
  answer?: string | null;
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
  handoff: () => invoke<Handoff>("agent_handoff"),
  answer: (questionId: string, answer: string | null, dismiss = false) => invoke<void>("agent_answer", { questionId, answer, dismiss }),
  takeOver: (profileId: string, chatId: string | null) => invoke<Hold>("agent_take_over", { profileId, chatId, reason: null }),
  returnControl: (profileId: string, note: string | null) => invoke<void>("agent_return_control", { profileId, note }),
  showProfile: (profileId: string) => invoke<void>("agent_show_profile", { profileId }),
  mcpCommand: () => invoke<{ command: string | null; args: string[] }>("mcp_command"),
};

/* ------------------------------------------------------------ the user in the loop */

/** A question an agent waits on (ask_user). */
export interface Question {
  id: string;
  chatId: string;
  callId: string;
  chatTitle: string;
  text: string;
  choices: string[];
  askedAt: string;
  expiresAt: string;
}

/** A running profile in the user's hands: agents do not act on it until it is given back. */
export interface Hold {
  id: string;
  profileId: string;
  profileName: string;
  /** user (took it) or agent (asked for it). */
  by: "user" | "agent";
  /** agent, mcp or user. */
  source: string;
  reason: string;
  since: string;
  chatId: string | null;
  chats: string[];
  /** An agent is waiting for it right now. */
  waiting: boolean;
}

export interface Handoff {
  questions: Question[];
  holds: Hold[];
  /** Chat id → the profiles its agent has used in this run, the newest last. */
  driving: Record<string, string[]>;
}

const EMPTY: Handoff = { questions: [], holds: [], driving: {} };

export const useHandoff = create<Handoff>(() => EMPTY);

/** The hold on a profile, if the user has it. */
export function holdOf(h: Handoff, profileId: string): Hold | undefined {
  return h.holds.find((x) => x.profileId === profileId);
}

/** The chat the user is looking at now: news about it needs no toast. */
let watching: string | null = null;
export function setWatchedChat(id: string | null) {
  watching = id;
}

/** A chat to show when the agent page opens next (from a notice). */
let wanted: string | null = null;
export const OPEN_CHAT_EVENT = "camou:agent-chat";

export function wantedChat(): string | null {
  return wanted;
}

export function takeWantedChat(): string | null {
  const id = wanted;
  wanted = null;
  return id;
}

/** Goes to the agent page, on that chat. */
export function openChat(chatId: string) {
  wanted = chatId;
  useApp.getState().navigate("automation");
  window.dispatchEvent(new CustomEvent(OPEN_CHAT_EVENT, { detail: chatId }));
}

let wired = false;

/**
 * Keeps the questions and take-overs current for every page (the profile
 * list shows them too) and calls the user when an agent needs them: a tone,
 * and a note with a button to the chat. The app brings its window up as well
 * when it was hidden (src-tauri/src/automation/handoff.rs).
 */
export function wireHandoff() {
  if (wired) return;
  wired = true;
  let first = true;
  const apply = (next: Handoff) => {
    const prev = useHandoff.getState();
    useHandoff.setState({ questions: next.questions ?? [], holds: next.holds ?? [], driving: next.driving ?? {} });
    if (first) {
      first = false;
      return;
    }
    const app = useApp.getState();
    const seen = (chatId: string | null) => !!chatId && chatId === watching && !document.hidden;
    for (const q of next.questions ?? []) {
      if (prev.questions.some((x) => x.id === q.id)) continue;
      app.sound("notify");
      if (!seen(q.chatId)) app.toast("info", i18n.t("automation.agent.handoff.askedToast", { title: q.chatTitle }), { label: i18n.t("automation.agent.handoff.openChat"), run: () => openChat(q.chatId) });
    }
    for (const h of next.holds ?? []) {
      if (h.by !== "agent" || prev.holds.some((x) => x.id === h.id)) continue;
      app.sound("notify");
      const chat = h.chatId;
      if (!seen(chat)) {
        app.toast(
          "info",
          i18n.t("automation.agent.handoff.requestedToast", { name: h.profileName }),
          chat ? { label: i18n.t("automation.agent.handoff.openChat"), run: () => openChat(chat) } : undefined,
        );
      }
    }
  };
  void on<Handoff>("agent://handoff", (h) => apply(h));
  void agentApi.handoff().then(
    (h) => {
      if (first) apply(h);
    },
    () => undefined,
  );
}
