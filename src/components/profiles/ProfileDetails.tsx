/**
 * The panel beside the list: everything about one profile, its 2FA codes,
 * notes, data and history.
 */
import {
  Cloud,
  Copy,
  Dices,
  FolderOpen,
  History,
  ImageOff,
  KeyRound,
  Lock,
  LockOpen,
  Pencil,
  Pin,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  X,
  MonitorPlay,
  Share2,
} from "lucide-react";
import { useLive } from "@/lib/live";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { localeOf } from "@/lib/languages";
import { askConfirm, askText } from "@/components/Prompt";
import { RichTextEditor } from "@/components/profiles/RichText";
import { Badge, Button, Checkbox, IconButton, Input, cx } from "@/components/ui";
import { formatBytes } from "@/lib/browsers";
import { api } from "@/lib/ipc";
import {
  closeProfiles,
  openProfiles,
  type ClearKind,
  type DataUsage,
  errorText,
  guardState,
  type HistoryEntry,
  type Profile,
  profilesApi,
  proxyLabel,
  type TotpCode,
  trashProfiles,
  useProfiles,
  withUnlock,
} from "@/lib/profiles";
import { useApp } from "@/lib/store";
import { profileSynced, syncApi, type SyncVersion, teamCanEdit, useSync } from "@/lib/sync";
import { ProfileControl } from "@/components/automation/Handoff";
import { ExtIcon, RiskBadge } from "@/components/extensions/ExtIcon";
import { useExtensions, wireExtensions } from "@/lib/extensions";

const OS_LABEL: Record<string, string> = { windows: "Windows", macos: "macOS", linux: "Linux" };

function Section({ title, icon, children, actions }: { title: string; icon?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="border-b border-line px-4 py-3">
      <div className="mb-2 flex items-center gap-2">
        {icon && <span className="text-muted">{icon}</span>}
        <h3 className="flex-1 text-xs font-semibold tracking-wide text-muted uppercase">{title}</h3>
        {actions}
      </div>
      {children}
    </section>
  );
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_1fr] gap-2 py-0.5 text-sm">
      <span className="text-muted">{label}</span>
      <span className="selectable min-w-0 break-words">{children}</span>
    </div>
  );
}

/** "2 giờ 5 phút", "2h 5m", "2 ч 5 мин": Intl's short units in the language. */
function duration(seconds: number, lang: string): string {
  if (!seconds) return "—";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const unit = (n: number, u: "hour" | "minute" | "second") => new Intl.NumberFormat(localeOf(lang), { style: "unit", unit: u, unitDisplay: "narrow" }).format(n);
  if (h === 0 && m === 0) return unit(seconds, "second");
  if (h === 0) return unit(m, "minute");
  return `${unit(h, "hour")} ${unit(m, "minute")}`;
}

function dateTime(iso: string | null | undefined, lang: string): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(localeOf(lang), { dateStyle: "medium", timeStyle: "short" });
}

function Totp({ p, readOnly }: { p: Profile; readOnly: boolean }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [codes, setCodes] = useState<TotpCode[]>([]);
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState("");
  const [label, setLabel] = useState("");
  const [now, setNow] = useState(Date.now());

  const load = useCallback(() => {
    if (p.sealed || p.totp.length === 0) return setCodes([]);
    profilesApi.totpCodes(p.id).then(setCodes).catch(() => setCodes([]));
  }, [p.id, p.sealed, p.totp.length]);

  useEffect(load, [load]);
  // Count down every second and fetch new codes when one runs out.
  useEffect(() => {
    if (!codes.length) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [codes.length]);
  const fetchedAt = useRef(Date.now());
  useEffect(() => {
    fetchedAt.current = Date.now();
  }, [codes]);
  const elapsed = Math.floor((now - fetchedAt.current) / 1000);
  useEffect(() => {
    if (codes.some((c) => c.remaining - elapsed <= 0)) load();
  }, [elapsed, codes, load]);

  const add = async () => {
    try {
      await profilesApi.totpAdd(p.id, secret, label);
      setSecret("");
      setLabel("");
      setAdding(false);
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  if (p.sealed) return <p className="text-sm text-muted">{t("profiles.details.lockedSecrets")}</p>;
  return (
    <div className="flex flex-col gap-1.5">
      {codes.map((c) => {
        const left = Math.max(0, c.remaining - elapsed);
        return (
          <div key={c.id} className="group flex items-center gap-2 rounded-lg bg-panel-2 px-2.5 py-1.5">
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs text-muted">{c.issuer ? `${c.issuer} · ${c.label}` : c.label}</div>
              <div className="font-mono text-lg tracking-widest">{c.code.replace(/(\d{3})(?=\d)/g, "$1 ")}</div>
            </div>
            <div className="relative h-7 w-7">
              <svg viewBox="0 0 36 36" className="h-7 w-7 -rotate-90">
                <circle cx="18" cy="18" r="15" fill="none" stroke="var(--border)" strokeWidth="4" />
                <circle cx="18" cy="18" r="15" fill="none" stroke={left <= 5 ? "var(--danger)" : "var(--accent)"} strokeWidth="4" strokeDasharray={`${(left / c.period) * 94.2} 94.2`} />
              </svg>
              <span className="absolute inset-0 flex items-center justify-center text-[10px]">{left}</span>
            </div>
            <IconButton
              label={t("common.copy")}
              onClick={() => {
                void navigator.clipboard.writeText(c.code);
                toast("success", t("common.copied"));
              }}
            >
              <Copy size={14} />
            </IconButton>
            {!readOnly && (
              <IconButton label={t("common.delete")} className="opacity-0 group-hover:opacity-100" onClick={() => profilesApi.totpRemove(p.id, c.id).catch((e) => toast("error", errorText(e)))}>
                <Trash2 size={13} />
              </IconButton>
            )}
          </div>
        );
      })}
      {readOnly ? (
        !codes.length && <p className="text-sm text-muted">—</p>
      ) : adding ? (
        <div className="flex flex-col gap-2 rounded-lg border border-line p-2">
          <Input autoFocus placeholder={t("profiles.totp.secretPlaceholder")} value={secret} onChange={(e) => setSecret(e.target.value)} className="font-mono text-xs" />
          <Input placeholder={t("profiles.totp.label")} value={label} onChange={(e) => setLabel(e.target.value)} />
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={() => setAdding(false)}>
              {t("common.cancel")}
            </Button>
            <Button size="sm" variant="primary" disabled={!secret.trim()} onClick={add}>
              {t("profiles.totp.add")}
            </Button>
          </div>
        </div>
      ) : (
        <Button size="sm" variant="ghost" className="self-start" onClick={() => setAdding(true)}>
          <Plus size={13} /> {t("profiles.totp.add")}
        </Button>
      )}
    </div>
  );
}

function Notes({ p, readOnly }: { p: Profile; readOnly: boolean }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [value, setValue] = useState(p.notes);
  const timer = useRef<number | null>(null);
  const pending = useRef<string | null>(null);
  // Follow outside changes (unlocking reveals the notes, the edit form saves
  // them) unless there is a local edit not saved yet.
  useEffect(() => {
    if (pending.current === null) setValue(p.notes);
  }, [p.id, p.notes]);
  const flush = useCallback(() => {
    if (pending.current === null) return;
    const notes = pending.current;
    pending.current = null;
    profilesApi.update(p.id, { notes }).catch((e) => toast("error", errorText(e)));
  }, [p.id, toast]);
  useEffect(() => () => flush(), [flush]);
  if (p.sealed) return <p className="text-sm text-muted">{t("profiles.details.lockedSecrets")}</p>;
  return (
    <RichTextEditor
      value={value}
      placeholder={readOnly ? "—" : t("profiles.form.notesPlaceholder")}
      readOnly={readOnly}
      onChange={(html) => {
        setValue(html);
        pending.current = html;
        if (timer.current) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(flush, 800);
      }}
      className="max-h-80"
    />
  );
}

const KINDS: ClearKind[] = ["cookies", "history", "cache", "siteData", "sessions", "downloads"];

function Data({ p, readOnly }: { p: Profile; readOnly: boolean }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [usage, setUsage] = useState<DataUsage | null>(null);
  const [kinds, setKinds] = useState<ClearKind[]>([]);
  const [busy, setBusy] = useState(false);
  const load = () => {
    setBusy(true);
    profilesApi
      .dataUsage(p.id)
      .then(setUsage)
      .catch((e) => toast("error", errorText(e)))
      .finally(() => setBusy(false));
  };
  const clear = async () => {
    setBusy(true);
    const r = await withUnlock(p.id, () => profilesApi.clearData(p.id, kinds));
    setBusy(false);
    if (r) {
      toast("success", t("profiles.data.cleared", { size: formatBytes(r.freed) }));
      setKinds([]);
      load();
    }
  };
  return (
    <div className="flex flex-col gap-2 text-sm">
      {usage ? (
        usage.sealed ? (
          <p className="text-muted">{t("profiles.data.sealed", { size: formatBytes(usage.total) })}</p>
        ) : (
          <>
            <div className="text-muted">{t("profiles.data.total", { size: formatBytes(usage.profileTotal ?? usage.total) })}</div>
            {!readOnly && (
              <>
                <div className="grid grid-cols-2 gap-1.5">
                  {KINDS.map((k) => (
                    <Checkbox
                      key={k}
                      checked={kinds.includes(k)}
                      onChange={(v) => setKinds(v ? [...kinds, k] : kinds.filter((x) => x !== k))}
                      label={
                        <span>
                          {t(`profiles.clear.${k}`)} <span className="text-xs text-muted">{formatBytes(usage[k] ?? 0)}</span>
                        </span>
                      }
                    />
                  ))}
                </div>
                <Button size="sm" variant="danger" className="self-start" disabled={!kinds.length || busy || p.running} onClick={clear}>
                  {t("profiles.data.clear")}
                </Button>
              </>
            )}
          </>
        )
      ) : (
        <Button size="sm" className="self-start" onClick={load} disabled={busy}>
          {busy ? t("common.loading") : t("profiles.data.measure")}
        </Button>
      )}
    </div>
  );
}

function HistoryList({ p }: { p: Profile }) {
  const { t, i18n } = useTranslation();
  const [items, setItems] = useState<HistoryEntry[] | null>(null);
  useEffect(() => {
    profilesApi.history(p.id, 100).then(setItems).catch(() => setItems([]));
    // Every change to the profile arrives as a new object: reload then.
  }, [p]);
  if (!items) return <p className="text-sm text-muted">{t("common.loading")}</p>;
  if (!items.length) return <p className="text-sm text-muted">{t("profiles.history.empty")}</p>;
  return (
    <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto text-sm">
      {items.map((h, i) => (
        <li key={i} className="flex gap-2">
          <span className="w-32 shrink-0 text-xs text-muted">{dateTime(h.at, i18n.language)}</span>
          <span className="min-w-0 flex-1">
            {t(`profiles.history.kinds.${h.kind}`, { defaultValue: h.kind, ...(h.detail ?? {}) })}
            {h.kind === "closed" && typeof h.detail?.seconds === "number" && <span className="text-muted"> · {duration(h.detail.seconds as number, i18n.language)}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The profile's versions on the sync server (settings and browser data). */
function SyncVersions({ p, readOnly }: { p: Profile; readOnly: boolean }) {
  const { t, i18n } = useTranslation();
  const toast = useApp((s) => s.toast);
  const lastSync = useSync((s) => s.status?.lastSync);
  const [kind, setKind] = useState<"profile" | "data">("profile");
  const [items, setItems] = useState<SyncVersion[] | null>(null);
  useEffect(() => {
    setItems(null);
    syncApi.versions(kind, p.id, p.team).then((r) => setItems(r.versions), () => setItems([]));
  }, [p.id, kind, lastSync]);
  const restore = async (v: SyncVersion) => {
    if (!(await askConfirm(t("sync.versions.restoreConfirm", { at: dateTime(v.updatedAt, i18n.language) }), t(`sync.versions.restoreBody.${kind}`)))) return;
    try {
      await syncApi.restoreVersion(kind, p.id, v.version, p.team);
      toast("success", t("sync.versions.restored"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  const who = (v: SyncVersion) => [typeof v.updatedBy === "string" ? v.updatedBy : v.updatedBy?.name, v.device].filter(Boolean).join(" · ");
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-1">
        {(["profile", "data"] as const).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setKind(k)}
            className={cx("rounded-md px-2 py-0.5 text-xs", kind === k ? "bg-accent/15 font-medium text-accent" : "text-muted hover:bg-panel-2")}
          >
            {t(`sync.versions.kinds.${k}`)}
          </button>
        ))}
      </div>
      {!items ? (
        <p className="text-sm text-muted">{t("common.loading")}</p>
      ) : !items.length ? (
        <p className="text-sm text-muted">{t("sync.versions.none")}</p>
      ) : (
        <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto text-sm">
          {items.map((v, i) => (
            <li key={v.version} className="flex items-center gap-2">
              <span className="w-32 shrink-0 text-xs text-muted">{dateTime(v.updatedAt, i18n.language)}</span>
              <span className="min-w-0 flex-1 truncate text-xs">
                {v.deleted ? t("sync.versions.deleted") : kind === "data" ? t("sync.versions.files", { count: v.files }) : `v${v.version}`}
                <span className="text-muted"> · {who(v)}</span>
              </span>
              {i === 0 ? (
                <Badge color="#10b981">{t("sync.versions.current")}</Badge>
              ) : readOnly ? null : (
                <Button size="sm" variant="ghost" onClick={() => void restore(v)} disabled={!!p.run}>
                  {t("sync.versions.restore")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface TabInfo {
  index: number;
  url: string;
  title: string;
}

/** The open tabs of a running profile. */
function Tabs({ id }: { id: string }) {
  const { t } = useTranslation();
  const [tabs, setTabs] = useState<TabInfo[] | null>(null);
  const load = useCallback(() => {
    profilesApi
      .control<TabInfo[]>(id, "tabs")
      .then(setTabs)
      .catch(() => setTabs(null));
  }, [id]);
  useEffect(() => {
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);
  const act = async (index: number, action: "focus" | "close") => {
    await profilesApi.control(id, "tabAction", { index, action }).catch(() => undefined);
    load();
  };
  const openUrl = async () => {
    const url = await askText(t("profiles.run.openUrl"), { initial: "https://" });
    if (url && url.trim() !== "https://") {
      await profilesApi.control(id, "openUrl", { url: url.trim() }).catch((e) => useApp.getState().toast("error", errorText(e)));
      load();
    }
  };
  return (
    <Section
      title={t("profiles.run.tabs", { count: tabs?.length ?? 0 })}
      actions={
        <>
          <IconButton label={t("profiles.run.openUrl")} onClick={openUrl}>
            <Plus size={13} />
          </IconButton>
          <IconButton label={t("common.refresh")} onClick={load}>
            <RefreshCw size={13} />
          </IconButton>
        </>
      }
    >
      <ul className="flex flex-col gap-0.5">
        {(tabs ?? []).map((tab) => (
          <li key={tab.index} className="group flex items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-panel-2">
            <button type="button" className="min-w-0 flex-1 text-left" onClick={() => act(tab.index, "focus")} title={tab.url}>
              <div className="truncate font-medium">{tab.title || tab.url}</div>
              <div className="truncate text-muted">{tab.url}</div>
            </button>
            <IconButton label={t("common.close")} onClick={() => act(tab.index, "close")} className="opacity-0 group-hover:opacity-100">
              <X size={12} />
            </IconButton>
          </li>
        ))}
      </ul>
    </Section>
  );
}

interface TrafficInfo {
  requests: number;
  bytes: number;
  up: number | null;
  down: number | null;
  /** Through the local relay: where it goes now, and its trouble. */
  proxy: { upstream: string; failures: number; lastError: string | null; open: number; rotates: boolean } | null;
  hosts: { host: string; requests: number; bytes: number }[];
}

/** Bytes per host for the current run, as bars. */
function Traffic({ id }: { id: string }) {
  const { t } = useTranslation();
  const [info, setInfo] = useState<TrafficInfo | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      profilesApi
        .control<TrafficInfo>(id, "traffic", { top: 10 })
        .then((v) => live && setInfo(v))
        .catch(() => undefined);
    void load();
    const timer = setInterval(load, 4000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [id]);
  const [rotating, setRotating] = useState(false);
  if (!info) return null;
  const max = Math.max(1, ...info.hosts.map((h) => h.bytes));
  const rotate = async () => {
    setRotating(true);
    try {
      const r = await profilesApi.control<{ proxy: string | null }>(id, "rotate", {});
      useApp.getState().toast("success", r.proxy ? t("proxies.rotatedTo", { proxy: r.proxy }) : t("proxies.rotated"));
    } catch (e) {
      useApp.getState().toast("error", errorText(e));
    } finally {
      setRotating(false);
    }
  };
  return (
    <Section title={t("profiles.run.trafficNow")}>
      <div className="mb-2 text-sm">
        <span className="font-medium">{formatBytes(info.bytes)}</span>
        <span className="text-muted"> · {t("profiles.run.requests", { count: info.requests })}</span>
        {info.up !== null && info.down !== null && (
          <span className="text-muted">
            {" "}
            · ↑ {formatBytes(info.up)} ↓ {formatBytes(info.down)}
          </span>
        )}
      </div>
      {info.proxy && (
        <div className="mb-3 rounded-lg bg-panel-2 p-2 text-xs">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-mono" title={info.proxy.upstream}>
              {info.proxy.upstream}
            </span>
            {info.proxy.rotates && (
              <Button size="sm" disabled={rotating} onClick={() => void rotate()}>
                <RefreshCw size={12} className={rotating ? "animate-spin" : ""} />
                {t("proxies.rotateNow")}
              </Button>
            )}
          </div>
          {info.proxy.failures > 0 && (
            <div className="mt-1 text-danger" title={info.proxy.lastError ?? ""}>
              {t("proxies.relayFailures", { count: info.proxy.failures })}: {info.proxy.lastError}
            </div>
          )}
        </div>
      )}
      <ul className="flex flex-col gap-1">
        {info.hosts.map((h) => (
          <li key={h.host} className="text-xs">
            <div className="flex justify-between gap-2">
              <span className="truncate" title={h.host}>
                {h.host}
              </span>
              <span className="shrink-0 tabular-nums text-muted">{formatBytes(h.bytes)}</span>
            </div>
            <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-panel-2">
              <div className="h-full rounded-full bg-accent" style={{ width: `${(h.bytes / max) * 100}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Screenshot({ p }: { p: Profile }) {
  const { t } = useTranslation();
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!p.screenshotAt) return setSrc(null);
    profilesApi.screenshot(p.id).then(setSrc).catch(() => setSrc(null));
  }, [p.id, p.screenshotAt]);
  return src ? (
    <img src={src} alt="" className="aspect-video w-full rounded-lg border border-line object-cover object-top" />
  ) : (
    <div className="flex aspect-video w-full flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-line text-xs text-muted">
      <ImageOff size={18} />
      {t("profiles.details.noScreenshot")}
    </div>
  );
}

export function ProfileDetails({ id }: { id: string }) {
  const { t, i18n } = useTranslation();
  const p = useProfiles((s) => s.profiles[id]);
  const library = useProfiles((s) => s.library);
  const openDialog = useProfiles((s) => s.openDialog);
  const toast = useApp((s) => s.toast);
  const synced = useSync((s) => profileSynced(s.status, id, p?.team));
  // A viewer (or a member outside their folders) only opens a team's profiles.
  const readOnly = useSync((s) => !teamCanEdit(s.status, p?.team, p?.groupId));
  const requireProxy = useApp((s) => !!s.settings?.requireProxy);
  if (!p) return null;
  const group = library.groups.find((g) => g.id === p.groupId);
  // The launch guard's view: shown only while it is on.
  const guard = requireProxy && !p.deletedAt ? guardState(p, library.groups) : null;
  const status = library.statuses.find((s) => s.id === p.statusId);
  const fp = p.fingerprint;
  const lang = i18n.language;

  const rename = async () => {
    const name = await askText(t("profiles.actions.rename"), { initial: p.name });
    if (name && name.trim() !== p.name) await withUnlock(p.id, () => profilesApi.update(p.id, { name: name.trim() }));
  };

  return (
    <aside className="flex w-[380px] shrink-0 flex-col border-l border-line bg-panel">
      <div className="flex items-start gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0 flex-1">
          {readOnly ? (
            <div className="truncate text-base font-semibold" title={t("teams.readOnly")}>
              {p.name}
            </div>
          ) : (
            <button type="button" className="flex max-w-full items-center gap-1.5 text-left text-base font-semibold hover:text-accent" onClick={rename} title={t("profiles.actions.rename")}>
              <span className="truncate">{p.name}</span>
              <Pencil size={12} className="shrink-0 text-muted" />
            </button>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-1">
            <Badge color={p.engine === "camouwolf" ? "#0ea5e9" : "#f97316"}>{p.engine === "camouwolf" ? "Camouwolf" : "Camoucat"}</Badge>
            <Badge>{OS_LABEL[p.os] ?? p.os}</Badge>
            {p.browserVersion && <Badge>{p.browserVersion}</Badge>}
            {p.locked && (
              <Badge color={p.sealed ? "#ef4444" : "#10b981"}>
                {p.sealed ? <Lock size={10} /> : <LockOpen size={10} />} {p.sealed ? t("profiles.badges.locked") : t("profiles.badges.unlocked")}
              </Badge>
            )}
            {p.ephemeral && <Badge color="#8b5cf6">{t("profiles.badges.ephemeral")}</Badge>}
            {p.deletedAt && <Badge color="#ef4444">{t("profiles.badges.trashed")}</Badge>}
            {guard === "blocked" && (
              <Badge color="#ef4444" title={t("profiles.guard.blockedHint")}>
                {t("profiles.guard.blocked")}
              </Badge>
            )}
            {guard === "allowed" && (
              <Badge color="#f59e0b" title={t("profiles.guard.directHint")}>
                {t("profiles.guard.direct")}
              </Badge>
            )}
          </div>
        </div>
        <IconButton label={t("common.close")} onClick={() => useProfiles.getState().setDetails(null)}>
          <X size={16} />
        </IconButton>
      </div>

      <div className="flex gap-1 border-b border-line px-3 py-2">
        {!p.deletedAt &&
          (p.run ? (
            <Button size="sm" onClick={() => void closeProfiles([p.id])} disabled={p.run.state !== "running" && p.run.state !== "unresponsive"}>
              <Square size={11} className="fill-current" /> {t("profiles.run.close")}
            </Button>
          ) : (
            <Button size="sm" variant="primary" onClick={() => void openProfiles([p.id])} disabled={p.busy}>
              <Play size={12} className="fill-current" /> {t("profiles.run.open")}
            </Button>
          ))}
        {(p.run?.state === "running" || p.run?.state === "unresponsive") && (
          <>
            <IconButton label={t("live.watch")} className="h-7 w-7" onClick={() => void useLive.getState().watch(p.id, p.name)}>
              <MonitorPlay size={14} />
            </IconButton>
            <IconButton label={t("live.share.menu")} className="h-7 w-7" onClick={() => useLive.setState({ shareFor: p.id })}>
              <Share2 size={14} />
            </IconButton>
          </>
        )}
        {!readOnly && (
          <Button size="sm" onClick={() => (p.sealed ? openDialog({ kind: "unlock", id: p.id }) : openDialog({ kind: "edit", id: p.id }))}>
            <Pencil size={13} /> {t("profiles.actions.edit")}
          </Button>
        )}
        {readOnly ? null : p.sealed ? (
          <Button size="sm" onClick={() => openDialog({ kind: "unlock", id: p.id })}>
            <LockOpen size={13} /> {t("profiles.password.unlock")}
          </Button>
        ) : p.locked ? (
          <Button size="sm" onClick={() => profilesApi.lock([p.id])} disabled={!!p.run} title={p.run ? t("profiles.run.lockWhileOpen") : undefined}>
            <Lock size={13} /> {t("profiles.actions.lockNow")}
          </Button>
        ) : null}
        <IconButton label={p.pinned ? t("profiles.actions.unpin") : t("profiles.actions.pin")} onClick={() => profilesApi.update(p.id, { pinned: !p.pinned })}>
          <Pin size={14} className={cx(p.pinned && "fill-current text-accent")} />
        </IconButton>
        <IconButton
          label={t("profiles.actions.openFolder")}
          onClick={async () => {
            try {
              await api.revealPath(await profilesApi.folder(p.id));
            } catch (e) {
              toast("error", errorText(e));
            }
          }}
        >
          <FolderOpen size={14} />
        </IconButton>
        <div className="flex-1" />
        {!p.deletedAt && !readOnly && (
          <IconButton label={t("profiles.actions.trash")} onClick={() => trashProfiles([p.id])} className="hover:text-danger">
            <Trash2 size={14} />
          </IconButton>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="px-4 pt-3">
          <Screenshot p={p} />
        </div>
        {!p.deletedAt && <ProfileControl p={p} />}
        {p.run?.state === "running" && <Tabs id={p.id} />}
        {p.run?.state === "running" && <Traffic id={p.id} />}
        <Section title={t("profiles.details.overview")}>
          <Item label={t("profiles.form.group")}>{group ? <Badge color={group.color}>{group.name}</Badge> : "—"}</Item>
          <Item label={t("profiles.form.status")}>{status ? <Badge color={status.color}>{status.name}</Badge> : "—"}</Item>
          <Item label={t("profiles.form.tags")}>
            {p.tags.length ? (
              <span className="flex flex-wrap gap-1">
                {p.tags.map((tag) => (
                  <Badge key={tag} color={library.tags.find((x) => x.name.toLowerCase() === tag.toLowerCase())?.color}>
                    {tag}
                  </Badge>
                ))}
              </span>
            ) : (
              "—"
            )}
          </Item>
          <Item label={t("profiles.form.tabs.proxy")}>{p.sealed ? t("profiles.details.hidden") : proxyLabel(p.proxy) || t("profiles.details.noProxy")}</Item>
          <Item label={t("profiles.form.locale")}>{p.locale.mode === "auto" ? t("profiles.details.fromIp") : p.locale.value || "—"}</Item>
          <Item label={t("profiles.form.timezone")}>{p.timezone.mode === "auto" ? t("profiles.details.fromIp") : p.timezone.value || "—"}</Item>
          <Item label={t("profiles.form.geolocation")}>
            {p.geolocation.mode === "auto"
              ? t("profiles.details.fromIp")
              : p.geolocation.mode === "block"
                ? t("profiles.form.block")
                : `${p.geolocation.latitude}, ${p.geolocation.longitude}`}
          </Item>
          <Item label={t("profiles.form.tabs.extensions")}>
            <ProfileExtensions engine={p.engine} own={p.extensions ?? []} groupExts={group?.extensions ?? []} />
          </Item>
          <Item label={t("profiles.form.startUrls")}>{p.sealed ? t("profiles.details.hidden") : p.startUrls.length ? p.startUrls.join(", ") : "—"}</Item>
          <Item label={t("profiles.details.created")}>{dateTime(p.createdAt, lang)}</Item>
          <Item label={t("profiles.details.lastOpened")}>{dateTime(p.lastOpenedAt, lang)}</Item>
          <Item label={t("profiles.details.opens")}>
            {p.openCount} · {duration(p.runSeconds, lang)}
          </Item>
          <Item label={t("profiles.details.traffic")}>
            {p.trafficBytes ? `${formatBytes(p.trafficBytes)} · ${t("profiles.run.requests", { count: p.trafficRequests })}` : "—"}
          </Item>
          <Item label="ID">
            <span className="font-mono text-xs">{p.id}</span>
          </Item>
        </Section>

        <Section
          title={t("profiles.details.fingerprint")}
          icon={<ShieldCheck size={13} />}
          actions={
            !readOnly && (
              <Button
                size="sm"
                variant="ghost"
                onClick={async () => {
                  const r = await withUnlock(p.id, () => profilesApi.regenerate([p.id], null));
                  if (r) toast("success", t("profiles.toast.regenerated", { count: 1 }));
                }}
              >
                <Dices size={13} /> {t("profiles.actions.regenerate")}
              </Button>
            )
          }
        >
          {p.fingerprintOptions?.passthrough === true ? (
            // The stored record is not used: sites see this computer.
            <p className="text-sm text-muted">{t("profiles.details.passthrough")}</p>
          ) : fp ? (
            <>
              <Item label="User-Agent">
                <span className="text-xs">{fp.userAgent}</span>
              </Item>
              <Item label={t("profiles.details.screen")}>
                {fp.screen.width}×{fp.screen.height}
                {/* Firefox's ratios are 60/n (1.7647...): two decimals are enough to read. */}
                {fp.devicePixelRatio ? ` @${Number(fp.devicePixelRatio.toFixed(2))}x` : ""}
                {/* A device preset leaves the window to the browser: none is claimed. */}
                {fp.window.width > 0 ? ` · ${t("profiles.details.window")} ${fp.window.width}×${fp.window.height}` : ""}
              </Item>
              <Item label="GPU">
                <span className="text-xs">{fp.gpu.renderer || "—"}</span>
              </Item>
              <Item label="CPU / RAM">
                {fp.cores ?? "?"} {t("profiles.details.cores")}
                {fp.memory ? ` · ${fp.memory} GB` : ""}
              </Item>
              <Item label={t("profiles.details.languages")}>{fp.languages.join(", ") || "—"}</Item>
              <Item label={t("profiles.details.generated")}>{dateTime(fp.generatedAt, lang)}</Item>
            </>
          ) : (
            <p className="text-sm text-muted">{t("profiles.details.noFingerprint")}</p>
          )}
        </Section>

        <Section title={t("profiles.details.totp")} icon={<KeyRound size={13} />}>
          <Totp p={p} readOnly={readOnly} />
        </Section>

        <Section title={t("profiles.details.notes")}>
          <Notes key={p.id} p={p} readOnly={readOnly} />
        </Section>

        <Section title={t("profiles.details.data")}>
          <Data key={p.id} p={p} readOnly={readOnly} />
        </Section>

        <Section title={t("profiles.details.history")} icon={<History size={13} />}>
          <HistoryList p={p} />
        </Section>

        {synced && (
          <Section title={t("sync.versions.title")} icon={<Cloud size={13} />}>
            <SyncVersions key={p.id} p={p} readOnly={readOnly} />
          </Section>
        )}
      </div>
    </aside>
  );
}

/** The extensions the profile loads: its group's and its own, for its engine. */
function ProfileExtensions({ engine, own, groupExts }: { engine: string; own: string[]; groupExts: string[] }) {
  const list = useExtensions((s) => s.list);
  const loaded = useExtensions((s) => s.loaded);
  const refresh = useExtensions((s) => s.refresh);
  useEffect(() => {
    wireExtensions();
    if (!loaded) void refresh();
  }, [loaded, refresh]);
  const ids = [...new Set([...groupExts, ...own])];
  const used = list.filter((e) => ids.includes(e.id) && e.engine === engine && e.enabled);
  if (!used.length) return <>—</>;
  return (
    <span className="flex flex-col gap-1">
      {used.map((e) => (
        <span key={e.id} className="inline-flex items-center gap-1.5">
          <ExtIcon src={e.icon} size={14} />
          <span className="truncate">{e.name}</span>
          <RiskBadge e={e} />
        </span>
      ))}
    </span>
  );
}
