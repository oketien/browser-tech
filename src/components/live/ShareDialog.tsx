import { Copy, Eye, Link2, Square } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { liveApi, useLive } from "@/lib/live";
import { errorText, useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";
import { syncApi, type TeamMember, useSync } from "@/lib/sync";
import { Button, Checkbox, Dialog, Field, Select, Switch } from "../ui";

const MINUTES = [15, 30, 60, 120, 240, 480, 1440];

/** Share a running profile: a link that shows its screen, and maybe lets the viewer drive. */
export function ShareDialog() {
  const { t } = useTranslation();
  const profileId = useLive((s) => s.shareFor);
  const mine = useLive((s) => s.mine);
  const profile = useProfiles((s) => (profileId ? s.profiles[profileId] : undefined));
  const status = useSync((s) => s.status);
  const toast = useApp((s) => s.toast);
  const close = () => useLive.setState({ shareFor: null });
  const current = mine.find((s) => s.profileId === profileId && s.here);
  const [control, setControl] = useState(false);
  const [minutes, setMinutes] = useState("60");
  const [people, setPeople] = useState<TeamMember[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!profileId) return;
    setNow(Date.now());
    setChosen([]);
    setControl(false);
    void useLive.getState().refreshShares();
    // People this account is in a team with, once each.
    const teams = status?.teams ?? [];
    void Promise.all(teams.map((tm) => syncApi.teamMembers(tm.id).then((d) => d.members, () => [] as TeamMember[]))).then((lists) => {
      const seen = new Map<string, TeamMember>();
      for (const m of lists.flat()) if (m.userId !== status?.account?.userId && !m.disabled) seen.set(m.userId, m);
      setPeople([...seen.values()].sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email)));
    });
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [profileId]);

  const left = useMemo(() => (current ? Math.max(0, Math.round((current.expiresAt * 1000 - now) / 60000)) : 0), [current, now]);
  if (!profileId) return null;
  const signedIn = !!status?.account;
  const running = profile?.run?.state === "running" || profile?.run?.state === "unresponsive";

  const start = async () => {
    setBusy(true);
    try {
      const invitees = people.filter((p) => chosen.includes(p.userId)).map((p) => ({ userId: p.userId, publicKey: p.publicKey }));
      const r = await liveApi.shareStart(profileId, control, Number(minutes), invitees);
      await navigator.clipboard.writeText(r.link).catch(() => undefined);
      toast("success", r.sent ? t("live.share.startedSent", { count: r.sent }) : t("live.share.started"));
      await useLive.getState().refreshShares();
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
      title={t("live.share.title", { name: profile?.name ?? "" })}
      footer={
        current ? (
          <>
            <Button
              variant="danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                const ok = await liveApi.shareStop(current.id).then(
                  () => true,
                  (e) => (toast("error", errorText(e)), false),
                );
                await useLive.getState().refreshShares();
                setBusy(false);
                if (ok) close();
              }}
            >
              <Square size={14} />
              {t("live.share.stop")}
            </Button>
            <Button onClick={close}>{t("common.close")}</Button>
          </>
        ) : (
          <>
            <Button onClick={close}>{t("common.cancel")}</Button>
            <Button variant="primary" disabled={busy || !signedIn || !running} onClick={() => void start()}>
              <Link2 size={14} />
              {t("live.share.start")}
            </Button>
          </>
        )
      }
    >
      {!signedIn ? (
        <p className="text-sm text-muted">{t("live.share.needSync")}</p>
      ) : current ? (
        <div className="flex flex-col gap-4">
          <div>
            <div className="mb-1.5 text-sm font-medium">{t("live.share.link")}</div>
            <div className="flex gap-2">
              <input
                readOnly
                value={current.link ?? ""}
                onFocus={(e) => e.currentTarget.select()}
                className="selectable h-9 min-w-0 flex-1 rounded-lg border border-line bg-panel-2 px-3 font-mono text-xs"
              />
              <Button
                onClick={() => {
                  void navigator.clipboard.writeText(current.link ?? "");
                  toast("success", t("live.share.copied"));
                }}
              >
                <Copy size={14} />
                {t("live.share.copy")}
              </Button>
            </div>
            <p className="mt-1.5 text-xs text-muted">{t("live.share.linkHint")}</p>
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
            <span className="flex items-center gap-1.5">
              <Eye size={15} className="text-muted" />
              {t("live.share.viewers", { count: current.viewers })}
            </span>
            <span className={current.hostOnline ? "text-success" : "text-warning"}>{current.hostOnline ? t("live.share.online") : t("live.share.offline")}</span>
            <span className="text-muted">{t("live.share.left", { count: left })}</span>
            {current.sentTo.length > 0 && <span className="text-muted">{t("live.share.sentTo", { count: current.sentTo.length })}</span>}
          </div>
          <label className="flex items-center justify-between gap-3 rounded-xl border border-line p-3">
            <span>
              <span className="block text-sm font-medium">{t("live.share.control")}</span>
              <span className="block text-xs text-muted">{t("live.share.controlHint")}</span>
            </span>
            <Switch
              checked={current.control}
              label={t("live.share.control")}
              onChange={async (v) => {
                await liveApi.shareUpdate(current.id, v).catch((e) => toast("error", errorText(e)));
                await useLive.getState().refreshShares();
              }}
            />
          </label>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-muted">{t("live.share.explain")}</p>
          {!running && <p className="text-sm text-warning">{t("live.share.notRunning")}</p>}
          <label className="flex items-center justify-between gap-3 rounded-xl border border-line p-3">
            <span>
              <span className="block text-sm font-medium">{t("live.share.control")}</span>
              <span className="block text-xs text-muted">{t("live.share.controlHint")}</span>
            </span>
            <Switch checked={control} onChange={setControl} label={t("live.share.control")} />
          </label>
          <Field label={t("live.share.expires")}>
            <Select
              value={minutes}
              onChange={setMinutes}
              options={MINUTES.map((m) => ({ value: String(m), label: m < 60 ? t("live.share.minutes", { count: m }) : t("live.share.hours", { count: m / 60 }) }))}
            />
          </Field>
          <Field label={t("live.share.sendTo")} hint={people.length ? t("live.share.sendToHint") : t("live.share.noPeople")}>
            {people.length > 0 && (
              <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto rounded-xl border border-line p-2.5">
                {people.map((p) => (
                  <Checkbox
                    key={p.userId}
                    checked={chosen.includes(p.userId)}
                    onChange={(v) => setChosen((c) => (v ? [...c, p.userId] : c.filter((x) => x !== p.userId)))}
                    label={
                      <span>
                        {p.name || p.email} <span className="text-muted">· {p.email}</span>
                      </span>
                    }
                  />
                ))}
              </div>
            )}
          </Field>
        </div>
      )}
    </Dialog>
  );
}
