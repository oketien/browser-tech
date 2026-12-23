/**
 * The user in the AI agent's loop: the question the agent waits on, the bar
 * shown while the user has a profile it was using, the button to take one,
 * and the marks on the profile list and details.
 */
import { AppWindow, Hand, MessageCircleQuestion, MonitorPlay, Undo2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge, Button, cx, Input, Select, Textarea } from "@/components/ui";
import { agentApi, type Hold, holdOf, type Question, useHandoff } from "@/lib/agent";
import i18n from "@/lib/i18n";
import { errorMessage } from "@/lib/ipc";
import { useLive } from "@/lib/live";
import { errorText, type Profile, useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";

/** An error from answering or giving back, in the user's words. */
function failure(e: unknown): string {
  const raw = errorMessage(e);
  if (raw.startsWith("[question_gone]")) return i18n.t("automation.agent.handoff.gone");
  if (raw.startsWith("[not_held]")) return i18n.t("automation.agent.handoff.notHeld");
  return errorText(e);
}

/** Minutes left until a question times out, updated as they pass. */
function minutesLeft(iso: string): number {
  return Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 60_000));
}

function useMinutesLeft(iso: string): number {
  const [n, setN] = useState(() => minutesLeft(iso));
  useEffect(() => {
    setN(minutesLeft(iso));
    const timer = window.setInterval(() => setN(minutesLeft(iso)), 15_000);
    return () => window.clearInterval(timer);
  }, [iso]);
  return n;
}

/** The agent's open question, with its choices and a box for any other answer. */
export function QuestionCard({ q }: { q: Question }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const left = useMinutesLeft(q.expiresAt);
  const send = async (answer: string | null, dismiss = false) => {
    if (!dismiss && !answer?.trim()) return;
    setBusy(true);
    try {
      await agentApi.answer(q.id, answer, dismiss);
      setText("");
    } catch (e) {
      toast("error", failure(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section data-question={q.id} aria-label={t("automation.agent.handoff.askedTitle")} className="rounded-xl border border-accent/50 bg-accent/8 p-3">
      <div className="mb-1.5 flex items-center gap-2 text-xs text-muted">
        <MessageCircleQuestion size={14} className="text-accent" />
        <span className="flex-1 font-semibold text-fg">{t("automation.agent.handoff.askedTitle")}</span>
        <span>{t("automation.agent.handoff.timeLeft", { count: left })}</span>
      </div>
      <p className="mb-2.5 text-sm whitespace-pre-wrap select-text">{q.text}</p>
      {q.choices.length > 0 && (
        <div className="mb-2.5 flex flex-wrap gap-1.5">
          {q.choices.map((c) => (
            <Button key={c} size="sm" disabled={busy} onClick={() => void send(c)}>
              {c}
            </Button>
          ))}
        </div>
      )}
      <div className="flex items-end gap-2">
        <Textarea
          className="min-h-9 flex-1 resize-none"
          rows={Math.min(5, Math.max(1, text.split("\n").length))}
          value={text}
          placeholder={t("automation.agent.handoff.answerPlaceholder")}
          aria-label={t("automation.agent.handoff.answerPlaceholder")}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send(text);
            }
          }}
        />
        <Button variant="primary" disabled={busy || !text.trim()} onClick={() => void send(text)}>
          {t("automation.agent.handoff.answer")}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => void send(null, true)}>
          {t("automation.agent.handoff.dismiss")}
        </Button>
      </div>
    </section>
  );
}

/**
 * While the user has a profile: what the agent asked for, a way back to its
 * window, a note for the agent and the button that gives control back.
 */
export function TakeoverBar({ hold, compact }: { hold: Hold; compact?: boolean }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const giveBack = async () => {
    setBusy(true);
    try {
      await agentApi.returnControl(hold.profileId, note.trim() || null);
      setNote("");
    } catch (e) {
      toast("error", failure(e));
    } finally {
      setBusy(false);
    }
  };
  const status = hold.waiting ? t("automation.agent.handoff.agentWaiting") : hold.chats.length ? t("automation.agent.handoff.agentPauses") : t("automation.agent.handoff.agentsPause");
  return (
    <section data-takeover={hold.profileId} aria-label={t("automation.agent.handoff.youHaveControl", { name: hold.profileName })} className="rounded-xl border border-warning/50 bg-warning/10 p-3">
      <div className="flex items-start gap-2">
        <Hand size={15} className="mt-0.5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold" role="status">
            {t("automation.agent.handoff.youHaveControl", { name: hold.profileName })}
          </p>
          {hold.by === "agent" && (
            <p className="mt-0.5 text-sm whitespace-pre-wrap select-text">{hold.reason ? t("automation.agent.handoff.agentAsks", { reason: hold.reason }) : t("automation.agent.handoff.agentAsksNoReason")}</p>
          )}
          <p className="mt-0.5 text-xs text-muted">{status}</p>
        </div>
      </div>
      <div className={cx("mt-2.5 flex flex-wrap items-center gap-2", compact && "flex-col items-stretch")}>
        <div className="flex gap-1.5">
          <Button size="sm" onClick={() => void agentApi.showProfile(hold.profileId).catch((e) => toast("error", errorText(e)))}>
            <AppWindow size={13} />
            {t("automation.agent.handoff.showWindow")}
          </Button>
          <Button size="sm" onClick={() => void useLive.getState().watch(hold.profileId, hold.profileName)}>
            <MonitorPlay size={13} />
            {t("automation.agent.handoff.viewInApp")}
          </Button>
        </div>
        <Input
          className={cx("h-7 min-w-40 flex-1 text-xs", compact && "w-full")}
          value={note}
          maxLength={4000}
          placeholder={t("automation.agent.handoff.notePlaceholder")}
          aria-label={t("automation.agent.handoff.notePlaceholder")}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) void giveBack();
          }}
        />
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void giveBack()}>
          <Undo2 size={13} />
          {t("automation.agent.handoff.returnControl")}
        </Button>
      </div>
    </section>
  );
}

/** Takes a profile the chat's agent is using (the one it used last by default). */
export function TakeControl({ chatId }: { chatId: string }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const driving = useHandoff((s) => s.driving[chatId]);
  const profiles = useProfiles((s) => s.profiles);
  const open = (driving ?? [])
    .map((id) => profiles[id])
    .filter((p): p is Profile => !!p && (p.run?.state === "running" || p.run?.state === "unresponsive"))
    .reverse();
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  if (!open.length) return null;
  const target = open.find((p) => p.id === pick) ?? open[0];
  const take = async () => {
    setBusy(true);
    try {
      await agentApi.takeOver(target.id, chatId);
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-2">
      {open.length > 1 && <Select className="max-w-48" value={target.id} onChange={setPick} options={open.map((p) => ({ value: p.id, label: p.name }))} label={t("automation.agent.handoff.whichProfile")} />}
      <Button size="sm" disabled={busy} onClick={() => void take()} title={t("automation.agent.handoff.takeHint")}>
        <Hand size={13} />
        {open.length > 1 ? t("automation.agent.handoff.take") : t("automation.agent.handoff.takeNamed", { name: target.name })}
      </Button>
    </div>
  );
}

/** A small mark on the profile's row while the user has it. */
export function HandoffBadge({ id }: { id: string }) {
  const { t } = useTranslation();
  const hold = useHandoff((s) => holdOf(s, id));
  if (!hold) return null;
  return (
    <Badge color="#f59e0b" className="shrink-0" title={hold.reason ? `${t("automation.agent.handoff.rowTitle")}: ${hold.reason}` : t("automation.agent.handoff.rowTitle")}>
      <span data-handoff={id} className="inline-flex items-center gap-1">
        <Hand size={10} />
        {hold.waiting ? t("automation.agent.handoff.rowWaiting") : t("automation.agent.handoff.row")}
      </span>
    </Badge>
  );
}

/** The profile's panel: who controls it, and the button to take it from the agents. */
export function ProfileControl({ p }: { p: Profile }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const hold = useHandoff((s) => holdOf(s, p.id));
  const [busy, setBusy] = useState(false);
  const running = p.run?.state === "running" || p.run?.state === "unresponsive";
  if (!hold && !running) return null;
  return (
    <section className="border-b border-line px-4 py-3">
      <div className="mb-2 flex items-center gap-2">
        <Hand size={13} className="text-muted" />
        <h3 className="flex-1 text-xs font-semibold tracking-wide text-muted uppercase">{t("automation.agent.handoff.section")}</h3>
      </div>
      {hold ? (
        <TakeoverBar hold={hold} compact />
      ) : (
        <div className="space-y-1.5">
          <Button
            size="sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await agentApi.takeOver(p.id, null);
              } catch (e) {
                toast("error", errorText(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            <Hand size={13} />
            {t("automation.agent.handoff.take")}
          </Button>
          <p className="text-xs text-muted">{t("automation.agent.handoff.takeHint")}</p>
        </div>
      )}
    </section>
  );
}
