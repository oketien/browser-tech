import { ChevronDown, ChevronUp, Copy, Square, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { liveApi, useLive } from "@/lib/live";
import { errorText, useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";
import { Button, Checkbox, cx, Dialog, Field, IconButton, Input, Select, Switch } from "../ui";

const isRunning = (s: string | undefined) => s === "running" || s === "unresponsive";

/** Choose a main profile and the ones that do what is done in it. */
export function MirrorDialog() {
  const { t } = useTranslation();
  const open = useLive((s) => s.mirrorOpen);
  const pick = useLive((s) => s.mirrorPick);
  const profiles = useProfiles((s) => s.profiles);
  const toast = useApp((s) => s.toast);
  const running = useMemo(
    () => Object.values(profiles).filter((p) => isRunning(p.run?.state) && !p.deletedAt).sort((a, b) => a.name.localeCompare(b.name)),
    [profiles],
  );
  const [leader, setLeader] = useState("");
  const [followers, setFollowers] = useState<string[]>([]);
  const [scroll, setScroll] = useState(true);
  const [lo, setLo] = useState("0");
  const [hi, setHi] = useState("0");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const ids = running.map((p) => p.id);
    const chosen = pick.filter((id) => ids.includes(id));
    const first = chosen[0] ?? ids[0] ?? "";
    setLeader(first);
    setFollowers((chosen.length > 1 ? chosen : ids).filter((id) => id !== first));
  }, [open]);

  if (!open) return null;
  const close = () => useLive.setState({ mirrorOpen: false });
  const others = running.filter((p) => p.id !== leader);
  const chosen = followers.filter((id) => id !== leader && others.some((p) => p.id === id));

  const start = async () => {
    setBusy(true);
    try {
      const a = Math.max(0, Math.min(10_000, Number(lo) || 0));
      const b = Math.max(a, Math.min(10_000, Number(hi) || 0));
      const m = await liveApi.mirrorStart(leader, chosen, scroll, [a, b]);
      useLive.setState({ mirror: m, mirrorOpen: false });
      toast("success", t("live.mirror.started", { count: chosen.length }));
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={close}
      width="max-w-xl"
      title={t("live.mirror.title")}
      footer={
        <>
          <Button onClick={close}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={busy || !leader || !chosen.length} onClick={() => void start()}>
            <Copy size={14} />
            {t("live.mirror.start", { count: chosen.length })}
          </Button>
        </>
      }
    >
      {running.length < 2 ? (
        <p className="text-sm text-muted">{t("live.mirror.needTwo")}</p>
      ) : (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-muted">{t("live.mirror.explain")}</p>
          <Field label={t("live.mirror.leader")}>
            <Select value={leader} onChange={setLeader} options={running.map((p) => ({ value: p.id, label: p.name }))} />
          </Field>
          <Field label={t("live.mirror.followers")}>
            <div className="flex flex-col gap-2 rounded-xl border border-line p-2.5">
              <Checkbox
                checked={chosen.length === others.length && others.length > 0}
                indeterminate={chosen.length > 0}
                onChange={(v) => setFollowers(v ? others.map((p) => p.id) : [])}
                label={<span className="font-medium">{t("live.mirror.all", { count: others.length })}</span>}
              />
              <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto pl-1">
                {others.map((p) => (
                  <Checkbox
                    key={p.id}
                    checked={chosen.includes(p.id)}
                    onChange={(v) => setFollowers((f) => (v ? [...f, p.id] : f.filter((x) => x !== p.id)))}
                    label={p.name}
                  />
                ))}
              </div>
            </div>
          </Field>
          <label className="flex items-center justify-between gap-3">
            <span className="text-sm">{t("live.mirror.scroll")}</span>
            <Switch checked={scroll} onChange={setScroll} label={t("live.mirror.scroll")} />
          </label>
          <Field label={t("live.mirror.delay")} hint={t("live.mirror.delayHint")}>
            <div className="flex items-center gap-2">
              <Input type="number" min={0} max={10000} step={100} value={lo} onChange={(e) => setLo(e.target.value)} className="w-28" />
              <span className="text-muted">–</span>
              <Input type="number" min={0} max={10000} step={100} value={hi} onChange={(e) => setHi(e.target.value)} className="w-28" />
              <span className="text-sm text-muted">ms</span>
            </div>
          </Field>
          <p className="text-xs text-muted">{t("live.mirror.limits")}</p>
        </div>
      )}
    </Dialog>
  );
}

/** While profiles follow one: who, how it goes, and a way to stop. */
export function MirrorBar() {
  const { t } = useTranslation();
  const mirror = useLive((s) => s.mirror);
  const profiles = useProfiles((s) => s.profiles);
  const toast = useApp((s) => s.toast);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!mirror.on) return;
    // Counts move with every step: look again now and then while it runs.
    const timer = window.setInterval(() => void liveApi.mirrorStatus().then((m) => useLive.setState({ mirror: m ?? { on: false } }), () => undefined), 2000);
    return () => window.clearInterval(timer);
  }, [mirror.on]);
  if (!mirror.on) return null;
  const name = (id?: string) => (id && profiles[id]?.name) || id || "";
  const list = mirror.followers ?? [];
  const missed = list.reduce((n, f) => n + f.missed, 0);
  return (
    <div className="fixed bottom-4 left-1/2 z-[44] w-[min(560px,calc(100vw-2rem))] -translate-x-1/2 rounded-2xl border border-accent/40 bg-panel shadow-2xl">
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="relative flex h-2.5 w-2.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60" />
          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-accent" />
        </span>
        <span className="min-w-0 flex-1 truncate text-sm">
          {t("live.mirror.bar", { leader: name(mirror.leader), count: list.length })}
          {missed > 0 && <span className="ml-2 text-warning">{t("live.mirror.missed", { count: missed })}</span>}
        </span>
        <IconButton label={open ? t("live.mirror.hideList") : t("live.mirror.showList")} onClick={() => setOpen((o) => !o)}>
          {open ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
        </IconButton>
        <Button size="sm" variant="danger" onClick={() => void liveApi.mirrorStop().catch((e) => toast("error", errorText(e)))}>
          <Square size={12} />
          {t("live.mirror.stop")}
        </Button>
      </div>
      {open && (
        <div className="max-h-56 overflow-y-auto border-t border-line px-3 py-2">
          {list.map((f) => (
            <div key={f.id} className="flex items-center gap-2 py-1 text-sm">
              <span className="min-w-0 flex-1 truncate">{name(f.id)}</span>
              <span className="text-xs text-muted">{t("live.mirror.done", { count: f.done })}</span>
              {f.waiting > 0 && <span className="text-xs text-muted">{t("live.mirror.waiting", { count: f.waiting })}</span>}
              <span className={cx("text-xs", f.missed ? "text-warning" : "text-muted")} title={f.lastError || undefined}>
                {t("live.mirror.missed", { count: f.missed })}
              </span>
              <IconButton label={t("live.mirror.remove")} className="h-6 w-6" onClick={() => void liveApi.mirrorRemove(f.id).catch(() => undefined)}>
                <X size={13} />
              </IconButton>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
