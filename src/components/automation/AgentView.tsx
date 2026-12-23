/**
 * The AI agent (81): chats in which a model works the profiles through the
 * app's tools, as the user watches; its settings (provider, key, model).
 */
import { Bot, Brain, Check, ChevronRight, CircleAlert, Hand, Image, Loader2, MessageCircleQuestion, MessageSquarePlus, Pencil, Send, Settings2, Square, Trash2, Undo2, Users, Wrench, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { localeOf } from "@/lib/languages";
import { ProfileMultiPicker } from "@/components/cookies/ProfilePickers";
import { askConfirm, askText } from "@/components/Prompt";
import { Badge, Button, cx, Dialog, EmptyState, IconButton, Input, Segmented, Select, Textarea } from "@/components/ui";
import {
  type AgentSettings,
  type AgentSettingsInput,
  agentApi,
  applyEvent,
  type Chat,
  type ChatEvent,
  type ChatInfo,
  type Effort,
  type Entry,
  MODELS,
  OPEN_CHAT_EVENT,
  type Provider,
  setWatchedChat,
  takeWantedChat,
  useHandoff,
} from "@/lib/agent";
import { api, on } from "@/lib/ipc";
import { errorText, formatDateTime, useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";
import { QuestionCard, TakeControl, TakeoverBar } from "./Handoff";
import { Markdown } from "./Markdown";

let lastChat: string | null = null;

/** The chat the tab shows next time it opens (a task's run). */
export function focusChat(id: string) {
  lastChat = id;
}

export function AgentView() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [chats, setChats] = useState<ChatInfo[] | null>(null);
  const [current, setCurrentState] = useState<string | null>(() => {
    // A notice's button asked for this chat.
    lastChat = takeWantedChat() ?? lastChat;
    return lastChat;
  });
  const [chat, setChat] = useState<Chat | null>(null);
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const setCurrent = (id: string | null) => {
    lastChat = id;
    setCurrentState(id);
  };

  const loadList = useCallback(async () => {
    try {
      setChats(await agentApi.chats());
    } catch (e) {
      toast("error", errorText(e));
    }
  }, [toast]);

  useEffect(() => {
    void loadList();
    void agentApi.settings().then(setSettings, (e) => toast("error", errorText(e)));
    const sub = on("agent://chats", () => void loadList());
    const show = (e: Event) => {
      takeWantedChat();
      setCurrent((e as CustomEvent<string>).detail);
    };
    window.addEventListener(OPEN_CHAT_EVENT, show);
    return () => {
      void sub.then((f) => f());
      window.removeEventListener(OPEN_CHAT_EVENT, show);
    };
  }, [loadList, toast]);

  // News about the chat in view needs no notice.
  useEffect(() => {
    setWatchedChat(current);
    return () => setWatchedChat(null);
  }, [current]);
  const questions = useHandoff((s) => s.questions);
  const holds = useHandoff((s) => s.holds);

  useEffect(() => {
    if (!current) {
      setChat(null);
      return;
    }
    let alive = true;
    void agentApi.chat(current).then(
      (c) => alive && setChat(c),
      () => alive && setCurrent(null),
    );
    const sub = on<ChatEvent>("agent://chat", (e) => {
      if (e.chatId !== current) return;
      setChat((c) => (c ? applyEvent(c, e) : c));
    });
    return () => {
      alive = false;
      void sub.then((f) => f());
    };
  }, [current]);

  // A chat picked from the list once it arrives, or the newest.
  useEffect(() => {
    if (chats && current && !chats.some((c) => c.id === current)) setCurrent(chats[0]?.id ?? null);
    else if (chats && !current && chats.length) setCurrent(chats[0].id);
  }, [chats, current]);

  const ready = settings && (settings.provider === "openai" ? !!settings.openaiModel && !!settings.openaiBaseUrl : settings.anthropicKeySet);

  const newChat = async () => {
    try {
      const c = await agentApi.newChat(null, t("automation.agent.newTitle"));
      // The list first: picking a chat it does not hold yet would fall back to its first.
      await loadList();
      setCurrent(c.id);
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  return (
    <div className="flex min-w-0 flex-1">
      <aside className="flex w-64 shrink-0 flex-col border-r border-line">
        <div className="flex items-center gap-1 p-3">
          <Button size="sm" variant="primary" className="flex-1" onClick={() => void newChat()}>
            <MessageSquarePlus size={14} />
            {t("automation.agent.new")}
          </Button>
          <IconButton label={t("automation.agent.settings")} onClick={() => setShowSettings(true)}>
            <Settings2 size={16} />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {chats?.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setCurrent(c.id)}
              className={cx("mb-0.5 flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm", c.id === current ? "bg-accent/12 text-fg" : "text-muted hover:bg-panel-2")}
            >
              {questions.some((q) => q.chatId === c.id) ? (
                <MessageCircleQuestion size={13} className="shrink-0 text-accent" aria-label={t("automation.agent.handoff.askedTitle")} />
              ) : holds.some((h) => h.chats.includes(c.id)) ? (
                <Hand size={13} className="shrink-0 text-warning" aria-label={t("automation.agent.handoff.rowTitle")} />
              ) : c.state === "running" ? (
                <Loader2 size={13} className="shrink-0 animate-spin text-accent" />
              ) : c.state === "error" ? (
                <CircleAlert size={13} className="shrink-0 text-danger" />
              ) : (
                <Bot size={13} className="shrink-0" />
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate">{c.title}</span>
                <span className="block truncate text-[11px] text-muted">{c.taskName ? `⏱ ${c.taskName}` : formatDateTime(c.updatedAt)}</span>
              </span>
            </button>
          ))}
          {chats && !chats.length && <p className="px-2 py-4 text-xs text-muted">{t("automation.agent.noChats")}</p>}
        </div>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col">
        {settings && !ready && (
          <div className="flex items-center gap-3 border-b border-line bg-warning/10 px-5 py-2.5 text-sm">
            <CircleAlert size={15} className="shrink-0 text-warning" />
            <span className="flex-1">{t("automation.agent.setupFirst")}</span>
            <Button size="sm" onClick={() => setShowSettings(true)}>
              {t("automation.agent.settings")}
            </Button>
          </div>
        )}
        {chat ? (
          <ChatPane chat={chat} onScope={() => setScopeOpen(true)} onDeleted={() => setCurrent(null)} onChanged={setChat} />
        ) : (
          <EmptyState
            icon={<Bot size={26} />}
            title={t("automation.agent.emptyTitle")}
            body={t("automation.agent.emptyBody")}
            action={
              <Button variant="primary" onClick={() => void newChat()}>
                <MessageSquarePlus size={14} />
                {t("automation.agent.new")}
              </Button>
            }
          />
        )}
      </section>

      {showSettings && settings && <SettingsDialog value={settings} onClose={() => setShowSettings(false)} onSaved={setSettings} />}
      {scopeOpen && chat && (
        <ScopeDialog
          value={chat.profiles ?? []}
          onClose={() => setScopeOpen(false)}
          onSave={async (ids) => {
            try {
              setChat(await agentApi.updateChat(chat.id, { profiles: ids.length ? ids : null }));
              setScopeOpen(false);
            } catch (e) {
              toast("error", errorText(e));
            }
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------ a chat */

function ChatPane({ chat, onScope, onDeleted, onChanged }: { chat: Chat; onScope: () => void; onDeleted: () => void; onChanged: (c: Chat) => void }) {
  const { t, i18n } = useTranslation();
  const num = (n: number) => n.toLocaleString(localeOf(i18n.language));
  const toast = useApp((s) => s.toast);
  const profiles = useProfiles((s) => s.profiles);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  /** Where the view last scrolled itself to. */
  const autoTop = useRef(0);
  const running = chat.state === "running";
  const questions = useHandoff((s) => s.questions);
  const holds = useHandoff((s) => s.holds);
  const asked = questions.filter((q) => q.chatId === chat.id);
  const held = holds.filter((h) => h.chats.includes(chat.id) || h.chatId === chat.id);

  // Follows the newest line unless the user scrolled up to read.
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) {
      el.scrollTop = el.scrollHeight;
      autoTop.current = el.scrollTop;
    }
  }, [chat.log, running, asked.length, held.length]);
  useEffect(() => {
    stick.current = true;
  }, [chat.id]);

  const send = async () => {
    const body = text.trim();
    if (!body || running) return;
    setSending(true);
    try {
      await agentApi.send(chat.id, body);
      setText("");
      stick.current = true;
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setSending(false);
    }
  };

  const scopeText = chat.profiles?.length
    ? chat.profiles
        .map((id) => profiles[id]?.name)
        .filter(Boolean)
        .join(", ") || t("automation.agent.scopeGone")
    : t("automation.agent.scopeAll");
  const u = chat.usage;
  const tokens = u.input + u.output + u.cacheRead + u.cacheWrite;

  return (
    <>
      <div className="flex items-center gap-2 border-b border-line px-5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-semibold">{chat.title}</span>
            {chat.taskName && <Badge color="#0ea5e9">{t("automation.agent.fromTask", { name: chat.taskName })}</Badge>}
          </div>
          <div className="truncate text-xs text-muted">
            {chat.model || "—"}
            {tokens > 0 && ` · ${t("automation.agent.tokens", { input: num(u.input + u.cacheRead + u.cacheWrite), output: num(u.output), cached: num(u.cacheRead) })}`}
          </div>
        </div>
        <Button size="sm" variant="ghost" disabled={running} onClick={onScope} title={t("automation.agent.scopeHint")}>
          <Users size={13} />
          <span className="max-w-[220px] truncate">{scopeText}</span>
        </Button>
        <IconButton
          label={t("automation.agent.rename")}
          disabled={running}
          onClick={async () => {
            const title = await askText(t("automation.agent.renameTitle"), { initial: chat.title });
            if (title?.trim()) await agentApi.updateChat(chat.id, { title }).then(onChanged, (e) => toast("error", errorText(e)));
          }}
        >
          <Pencil size={15} />
        </IconButton>
        <IconButton
          label={t("common.delete")}
          disabled={running}
          onClick={async () => {
            if (!(await askConfirm(t("automation.agent.deleteTitle", { name: chat.title }), undefined, { danger: true, confirmLabel: t("common.delete") }))) return;
            try {
              await agentApi.deleteChat(chat.id);
              onDeleted();
            } catch (e) {
              toast("error", errorText(e));
            }
          }}
        >
          <Trash2 size={15} />
        </IconButton>
      </div>

      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
        onScroll={(e) => {
          // A scroll event can land after more lines came in: only moving up
          // from where the view put itself is the user leaving the bottom.
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) stick.current = true;
          else if (el.scrollTop < autoTop.current - 4) stick.current = false;
        }}
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-3">
          {!chat.log.length && <p className="py-10 text-center text-sm text-muted">{t("automation.agent.startHint")}</p>}
          {chat.log.map((e, i) => (
            <Line key={i} entry={e} live={running && i === chat.log.length - 1} />
          ))}
          {running && (
            <div className="flex min-h-7 items-center gap-2 text-xs text-muted">
              {asked.length || held.some((h) => h.waiting) ? <Hand size={13} className="text-warning" /> : <Loader2 size={13} className="animate-spin" />}
              <span className="flex-1">{asked.length ? t("automation.agent.handoff.waitingAnswer") : held.some((h) => h.waiting) ? t("automation.agent.handoff.waitingControl") : t("automation.agent.working")}</span>
              {!held.length && <TakeControl chatId={chat.id} />}
            </div>
          )}
          {held.map((h) => (
            <TakeoverBar key={h.id} hold={h} />
          ))}
          {asked.map((q) => (
            <QuestionCard key={q.id} q={q} />
          ))}
        </div>
      </div>

      <div className="border-t border-line px-5 py-3">
        <div className="mx-auto flex max-w-3xl items-end gap-2">
          <Textarea
            className="max-h-48 min-h-11 flex-1 resize-none"
            rows={Math.min(8, Math.max(1, text.split("\n").length))}
            value={text}
            placeholder={t("automation.agent.placeholder")}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {running ? (
            <Button variant="danger" onClick={() => void agentApi.stop(chat.id).catch((e) => toast("error", errorText(e)))}>
              <Square size={13} />
              {t("cookies.robot.stop")}
            </Button>
          ) : (
            <Button variant="primary" disabled={!text.trim() || sending} onClick={() => void send()}>
              <Send size={13} />
              {t("automation.agent.send")}
            </Button>
          )}
        </div>
        <p className="mx-auto mt-1.5 max-w-3xl text-[11px] text-muted">{t("automation.agent.composerHint")}</p>
      </div>
    </>
  );
}

/** A short line for what a tool was given. */
function inputSummary(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of ["profile", "url", "ref", "text", "key", "action", "recipe", "table", "name"]) {
    const v = o[k];
    if (typeof v === "string" && v) parts.push(k === "text" ? `“${v.length > 40 ? `${v.slice(0, 40)}…` : v}”` : v.length > 60 ? `${v.slice(0, 60)}…` : v);
  }
  return parts.join(" · ");
}

function Line({ entry: e, live }: { entry: Entry; live: boolean }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [open, setOpen] = useState(false);
  switch (e.kind) {
    case "user":
      return <div className="ml-auto max-w-[85%] rounded-2xl rounded-br-md bg-accent/15 px-3.5 py-2 text-sm whitespace-pre-wrap select-text">{e.text}</div>;
    case "text":
      if (!e.text && !live) return null;
      return e.text ? <Markdown text={e.text} /> : <div className="text-sm text-muted">…</div>;
    case "thinking":
      if (!e.text) return live ? <div className="flex items-center gap-1.5 text-xs text-muted italic"><Brain size={12} />{t("automation.agent.thinking")}</div> : null;
      return (
        <div className="text-xs text-muted">
          <button type="button" className="flex items-center gap-1.5 italic hover:text-fg" onClick={() => setOpen((x) => !x)}>
            <ChevronRight size={12} className={cx("transition-transform", open && "rotate-90")} />
            <Brain size={12} />
            {live ? t("automation.agent.thinking") : t("automation.agent.thought")}
          </button>
          {(open || live) && <div className="mt-1 ml-5 border-l border-line pl-3 whitespace-pre-wrap select-text">{e.text}</div>}
        </div>
      );
    case "tool": {
      const pending = e.ok == null;
      return (
        <div className="rounded-lg border border-line bg-panel text-xs">
          <button type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-left" onClick={() => setOpen((x) => !x)}>
            <ChevronRight size={12} className={cx("shrink-0 text-muted transition-transform", open && "rotate-90")} />
            {pending ? <Loader2 size={12} className="shrink-0 animate-spin text-accent" /> : e.ok ? <Check size={12} className="shrink-0 text-success" /> : <X size={12} className="shrink-0 text-danger" />}
            <Wrench size={12} className="shrink-0 text-muted" />
            <code className="shrink-0 font-semibold">{e.tool}</code>
            <span className="min-w-0 flex-1 truncate text-muted">{inputSummary(e.input)}</span>
            {e.image && <Image size={12} className="shrink-0 text-muted" />}
            {e.ms != null && <span className="shrink-0 text-muted tabular-nums">{e.ms < 1000 ? `${e.ms} ms` : `${(e.ms / 1000).toFixed(1)} s`}</span>}
          </button>
          {open && (
            <div className="space-y-2 border-t border-line px-3 py-2">
              <pre className="max-h-40 overflow-auto rounded bg-panel-2 p-2 font-mono text-[11px] whitespace-pre-wrap select-text">{JSON.stringify(e.input, null, 2)}</pre>
              {e.text && <pre className={cx("max-h-72 overflow-auto rounded bg-panel-2 p-2 font-mono text-[11px] whitespace-pre-wrap select-text", e.ok === false && "text-danger")}>{e.text}</pre>}
              {e.image && (
                <Button size="sm" onClick={() => void api.openAppFile(e.image as string).catch((x) => toast("error", errorText(x)))}>
                  <Image size={12} />
                  {t("automation.agent.openShot")}
                </Button>
              )}
            </div>
          )}
        </div>
      );
    }
    case "notice":
      return <div className="text-center text-xs text-muted">{e.text}</div>;
    case "question":
      return (
        <div className="max-w-[85%] rounded-xl border border-line bg-panel px-3 py-2 text-sm">
          <div className="mb-1 flex items-center gap-1.5 text-xs text-muted">
            <MessageCircleQuestion size={12} className="text-accent" />
            {t("automation.agent.handoff.asked")}
          </div>
          <p className="whitespace-pre-wrap select-text">{e.text}</p>
          {e.outcome === "answered" ? (
            <p className="mt-1.5 border-t border-line pt-1.5 whitespace-pre-wrap select-text">
              <span className="text-xs text-muted">{t("automation.agent.handoff.yourAnswer")} </span>
              {e.answer}
            </p>
          ) : e.outcome ? (
            <p className="mt-1.5 border-t border-line pt-1.5 text-xs text-muted">{t(`automation.agent.handoff.outcome_${e.outcome}`, { defaultValue: e.outcome })}</p>
          ) : null}
        </div>
      );
    case "takeover":
      return (
        <div className="flex items-center justify-center gap-1.5 text-center text-xs text-warning">
          <Hand size={12} />
          <span>
            {(e.input as { by?: string } | undefined)?.by === "agent"
              ? t("automation.agent.handoff.logRequested", { name: e.tool, reason: e.text || "—" })
              : t("automation.agent.handoff.logTaken", { name: e.tool })}
          </span>
        </div>
      );
    case "handback":
      return (
        <div className="flex flex-col items-center gap-0.5 text-center text-xs text-muted">
          <span className="flex items-center gap-1.5">
            <Undo2 size={12} />
            {e.outcome === "closed" ? t("automation.agent.handoff.logClosed", { name: e.tool }) : t("automation.agent.handoff.logReturned", { name: e.tool })}
          </span>
          {e.text && <span className="max-w-[85%] whitespace-pre-wrap select-text">“{e.text}”</span>}
        </div>
      );
    case "stopped":
      return <div className={cx("text-center text-xs", e.text === "refusal" ? "text-danger" : "text-muted")}>{t(`automation.agent.stopped_${e.text}`, { defaultValue: e.text })}</div>;
    case "error":
      return (
        <div className="flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">
          <CircleAlert size={15} className="mt-0.5 shrink-0" />
          <span className="whitespace-pre-wrap select-text">{errorText(e.text) || t("automation.agent.unknownError")}</span>
        </div>
      );
  }
}

/* ------------------------------------------------------------ scope */

function ScopeDialog({ value, onClose, onSave }: { value: string[]; onClose: () => void; onSave: (ids: string[]) => void }) {
  const { t } = useTranslation();
  const [ids, setIds] = useState(value);
  return (
    <Dialog
      open
      onClose={onClose}
      title={t("automation.agent.scopeTitle")}
      footer={
        <>
          <Button onClick={() => setIds([])}>{t("automation.agent.scopeAllButton")}</Button>
          <div className="flex-1" />
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" onClick={() => onSave(ids)}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-sm text-muted">{t("automation.agent.scopeBody")}</p>
      <ProfileMultiPicker value={ids} onChange={setIds} />
    </Dialog>
  );
}

/* ------------------------------------------------------------ settings */

function SettingsDialog({ value, onClose, onSaved }: { value: AgentSettings; onClose: () => void; onSaved: (s: AgentSettings) => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [d, setD] = useState<AgentSettingsInput>({
    provider: value.provider,
    anthropicModel: value.anthropicModel,
    effort: value.effort,
    openaiBaseUrl: value.openaiBaseUrl,
    openaiModel: value.openaiModel,
    maxSteps: value.maxSteps,
    anthropicKey: "",
    openaiKey: "",
  });
  const [check, setCheck] = useState<{ busy?: boolean; ok?: boolean; text?: string; models?: string[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const p = (x: Partial<AgentSettingsInput>) => {
    setD((o) => ({ ...o, ...x }));
    setCheck(null);
  };
  const isClaude = d.provider === "anthropic";
  const knownModel = MODELS.some((m) => m.value === d.anthropicModel);
  const modelOptions = useMemo(() => [...MODELS, { value: "__other", label: t("automation.agent.otherModel") }], [t]);

  const runCheck = async () => {
    setCheck({ busy: true });
    try {
      const r = await agentApi.check(d);
      setCheck({ ok: true, models: r.models, text: t("automation.agent.checkOk", { count: r.models.length }) });
    } catch (e) {
      setCheck({ ok: false, text: errorText(e) });
    }
  };
  const save = async () => {
    setSaving(true);
    try {
      onSaved(await agentApi.saveSettings(d));
      toast("success", t("automation.agent.saved"));
      onClose();
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-2xl"
      title={t("automation.agent.settings")}
      footer={
        <>
          <Button disabled={check?.busy} onClick={() => void runCheck()}>
            {check?.busy ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
            {t("automation.agent.check")}
          </Button>
          <div className="flex-1" />
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={saving} onClick={() => void save()}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Segmented<Provider>
          value={d.provider ?? "anthropic"}
          onChange={(provider) => p({ provider })}
          options={[
            { value: "anthropic", label: "Claude (Anthropic)" },
            { value: "openai", label: t("automation.agent.openai") },
          ]}
        />
        {isClaude ? (
          <>
            <label className="block space-y-1">
              <span className="text-xs text-muted">{t("automation.agent.apiKey")}</span>
              <div className="flex gap-2">
                <Input
                  type="password"
                  className="flex-1 font-mono"
                  autoComplete="off"
                  value={d.anthropicKey ?? ""}
                  placeholder={value.anthropicKeySet && !d.clearAnthropicKey ? t("automation.agent.keyKept", { hint: value.anthropicKeyHint }) : "sk-ant-…"}
                  onChange={(e) => p({ anthropicKey: e.target.value, clearAnthropicKey: false })}
                />
                {value.anthropicKeySet && !d.clearAnthropicKey && (
                  <Button onClick={() => p({ anthropicKey: "", clearAnthropicKey: true })}>{t("automation.agent.removeKey")}</Button>
                )}
              </div>
              <span className="block text-xs text-muted">{t("automation.agent.keyHint")}</span>
            </label>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-xs text-muted">{t("automation.agent.model")}</span>
                <Select className="w-full" value={knownModel ? (d.anthropicModel ?? "") : "__other"} onChange={(m) => p({ anthropicModel: m === "__other" ? "" : m })} options={modelOptions} />
                {!knownModel && <Input className="w-full font-mono" value={d.anthropicModel ?? ""} placeholder="claude-…" onChange={(e) => p({ anthropicModel: e.target.value })} />}
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-muted">{t("automation.agent.effort")}</span>
                <Select<Effort>
                  className="w-full"
                  value={d.effort ?? "high"}
                  onChange={(effort) => p({ effort })}
                  options={(["low", "medium", "high", "xhigh", "max"] as Effort[]).map((v) => ({ value: v, label: t(`automation.agent.effort_${v}`) }))}
                />
              </label>
            </div>
            <p className="text-xs text-muted">{t("automation.agent.claudeNotes")}</p>
          </>
        ) : (
          <>
            <label className="block space-y-1">
              <span className="text-xs text-muted">{t("automation.agent.baseUrl")}</span>
              <Input className="w-full font-mono" value={d.openaiBaseUrl ?? ""} placeholder="http://127.0.0.1:11434/v1" onChange={(e) => p({ openaiBaseUrl: e.target.value })} />
              <span className="block text-xs text-muted">{t("automation.agent.baseUrlHint")}</span>
            </label>
            <label className="block space-y-1">
              <span className="text-xs text-muted">{t("automation.agent.apiKeyOptional")}</span>
              <div className="flex gap-2">
                <Input
                  type="password"
                  className="flex-1 font-mono"
                  autoComplete="off"
                  value={d.openaiKey ?? ""}
                  placeholder={value.openaiKeySet && !d.clearOpenaiKey ? t("automation.agent.keyKept", { hint: value.openaiKeyHint }) : "sk-…"}
                  onChange={(e) => p({ openaiKey: e.target.value, clearOpenaiKey: false })}
                />
                {value.openaiKeySet && !d.clearOpenaiKey && <Button onClick={() => p({ openaiKey: "", clearOpenaiKey: true })}>{t("automation.agent.removeKey")}</Button>}
              </div>
            </label>
            <label className="block space-y-1">
              <span className="text-xs text-muted">{t("automation.agent.model")}</span>
              <Input className="w-full font-mono" list="agent-models" value={d.openaiModel ?? ""} placeholder="qwen3, gpt-…, llama…" onChange={(e) => p({ openaiModel: e.target.value })} />
              <datalist id="agent-models">
                {check?.models?.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
              <span className="block text-xs text-muted">{t("automation.agent.openaiNotes")}</span>
            </label>
          </>
        )}
        <label className="flex items-center gap-2 text-sm">
          {t("automation.agent.maxSteps")}
          <Input type="number" min={1} max={500} className="w-24" value={d.maxSteps ?? 60} onChange={(e) => p({ maxSteps: Math.max(1, Math.min(500, Number(e.target.value) || 1)) })} />
        </label>
        <p className="text-xs text-muted">{t("automation.agent.maxStepsHint")}</p>
        {check && !check.busy && (
          <div className={cx("rounded-lg px-3 py-2 text-sm", check.ok ? "bg-success/10 text-success" : "bg-danger/10 text-danger")}>
            {check.text}
            {check.ok && !isClaude && !!check.models?.length && <div className="mt-1 text-xs text-muted">{check.models.slice(0, 12).join(", ")}</div>}
          </div>
        )}
      </div>
    </Dialog>
  );
}
