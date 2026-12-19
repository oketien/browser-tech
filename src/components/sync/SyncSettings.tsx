/**
 * Settings → Sync (group J1): sign in to a Camou Sync server, what goes
 * there, devices, conflicts, restore points, and the server's admin pages.
 */
import {
  AlertTriangle,
  Check,
  Cloud,
  CloudOff,
  Copy,
  KeyRound,
  Laptop,
  LogOut,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserPlus,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm, askText } from "@/components/Prompt";
import { Badge, Button, Card, Checkbox, cx, Dialog, Field, IconButton, Input, Segmented, Select, Switch } from "@/components/ui";
import { formatBytes } from "@/lib/browsers";
import { errorText, formatDateTime, useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";
import {
  type AdminInvite,
  type AdminUser,
  onDeviceLogin,
  type ServerInfo,
  type SyncAccount,
  type SyncActivityItem,
  syncApi,
  type SyncConfig,
  type SyncConflict,
  type SyncDevice,
  type SyncSnapshot,
  type SyncUsage,
  useSync,
  wireSync,
} from "@/lib/sync";

const MIN_PASSWORD = 10;
/** The last server this window talked to, to fill the field next time. */
const LAST_SERVER = "camou.sync.server";

function Block({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between px-1">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">{title}</h3>
        {actions}
      </div>
      <Card>{children}</Card>
    </div>
  );
}

function ErrorLine({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">
      {error}
    </p>
  );
}

function useCopy() {
  const [copied, setCopied] = useState(false);
  return {
    copied,
    copy: async (text: string) => {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    },
  };
}

/* ------------------------------------------------------------ signed out */

type Mode = "login" | "register" | "device" | "recover";

function RecoveryCodeDialog({ code, onClose }: { code: string; onClose: () => void }) {
  const { t } = useTranslation();
  const [saved, setSaved] = useState(false);
  const { copied, copy } = useCopy();
  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={false}
      title={t("sync.recovery.title")}
      width="max-w-md"
      footer={
        <Button variant="primary" disabled={!saved} onClick={onClose}>
          {t("sync.recovery.done")}
        </Button>
      }
    >
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-muted">{t("sync.recovery.explain")}</p>
        <div className="selectable flex items-center justify-between gap-2 rounded-lg border border-line bg-panel-2 px-3 py-2.5 font-mono text-sm tracking-wide">
          <span>{code}</span>
          <IconButton label={t("common.copy")} onClick={() => void copy(code)}>
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </IconButton>
        </div>
        <p className="flex gap-2 rounded-lg bg-warning/10 px-3 py-2 text-xs text-warning">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          {t("sync.recovery.warning")}
        </p>
        <Checkbox checked={saved} onChange={setSaved} label={t("sync.recovery.saved")} />
      </div>
    </Dialog>
  );
}

function SignedOut() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [mode, setMode] = useState<Mode>("login");
  const [server, setServer] = useState(() => localStorage.getItem(LAST_SERVER) ?? "");
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [invite, setInvite] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [device, setDevice] = useState<{ userCode: string; fingerprint: string } | null>(null);

  useEffect(() => {
    const off = onDeviceLogin((r) => {
      setDevice(null);
      if (r.ok) toast("success", t("sync.signedIn", { email: r.account?.email ?? "" }));
      else setError(errorText(r.error ?? ""));
    });
    return () => void off.then((f) => f());
  }, [t, toast]);

  const check = async () => {
    setError(null);
    setInfo(null);
    if (!server.trim()) return null;
    try {
      const i = await syncApi.serverInfo(server.trim());
      setInfo(i);
      setServer(i.server);
      localStorage.setItem(LAST_SERVER, i.server);
      if (i.firstUser) setMode("register");
      return i;
    } catch (e) {
      setError(errorText(e));
      return null;
    }
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const submit = () =>
    run(async () => {
      const i = info ?? (await check());
      if (!i) return;
      const needsPassword = mode === "register" || mode === "recover";
      if (needsPassword && password.length < MIN_PASSWORD) throw new Error(t("sync.errors.short", { count: MIN_PASSWORD }));
      if (needsPassword && password !== password2) throw new Error(t("profiles.form.errors.passwordMatch"));
      if (mode === "login") {
        const a = await syncApi.login(i.server, email.trim(), password);
        toast("success", t("sync.signedIn", { email: a.email }));
      } else if (mode === "register") {
        // The account arrives through the status event, which replaces this
        // form: the code goes to the shared store so it still shows.
        const r = await syncApi.register({ server: i.server, email: email.trim(), name: name.trim(), password, invite: invite.trim() });
        useSync.setState({ recoveryCode: r.recoveryCode });
      } else if (mode === "recover") {
        const r = await syncApi.recover(i.server, email.trim(), code.trim(), password);
        toast("success", t("sync.signedIn", { email: r.account.email }));
        // The used code no longer works: show the new one, like at sign-up.
        if (r.recoveryCode) useSync.setState({ recoveryCode: r.recoveryCode });
      } else {
        const d = await syncApi.deviceStart(i.server);
        setDevice(d);
      }
    });

  const cancelDevice = async () => {
    await syncApi.deviceCancel();
    setDevice(null);
  };

  return (
    <Card>
      <div className="flex flex-col gap-4 px-5 py-4">
        <p className="text-xs text-muted">{t("sync.intro")}</p>
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="font-medium">{t("sync.server")}</span>
          <div className="flex gap-2">
            <Input
              value={server}
              placeholder="https://sync.example.com"
              onChange={(e) => {
                setServer(e.target.value);
                setInfo(null);
              }}
              onBlur={() => void check()}
              className="flex-1 font-mono text-xs"
              disabled={!!device}
            />
            <Button onClick={() => void check()} disabled={!server.trim() || !!device}>
              {t("sync.check")}
            </Button>
          </div>
          {info && (
            <span className="flex items-center gap-1.5 text-xs text-success">
              <ShieldCheck size={13} /> {t("sync.serverOk", { version: info.version })}
              {info.firstUser && <span className="text-muted"> · {t("sync.firstUser")}</span>}
            </span>
          )}
          {info?.insecure && (
            <span className="flex items-center gap-1.5 text-xs text-warning">
              <AlertTriangle size={13} /> {t("sync.insecure")}
            </span>
          )}
        </label>

        {device ? (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-line bg-panel-2 px-4 py-5 text-center">
            <p className="text-sm">{t("sync.device.typeThere")}</p>
            <div className="selectable font-mono text-3xl font-semibold tracking-[0.2em]">{device.userCode}</div>
            <p className="text-xs text-muted">{t("sync.device.compare", { code: device.fingerprint })}</p>
            <p className="flex items-center gap-2 text-xs text-muted">
              <RefreshCw size={12} className="animate-spin" /> {t("sync.device.waiting")}
            </p>
            <Button size="sm" onClick={() => void cancelDevice()}>
              {t("common.cancel")}
            </Button>
          </div>
        ) : (
          <>
            <Segmented
              value={mode}
              onChange={(m) => {
                setMode(m);
                setError(null);
              }}
              options={[
                { value: "login", label: t("sync.modes.login") },
                { value: "register", label: t("sync.modes.register") },
                { value: "device", label: t("sync.modes.device") },
                { value: "recover", label: t("sync.modes.recover") },
              ]}
            />
            <form
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              {mode === "device" && <p className="text-xs text-muted">{t("sync.device.explain")}</p>}
              {mode === "register" && info && info.signup === "closed" && !info.firstUser && (
                <p className="text-xs text-warning">{t("sync.signupClosed")}</p>
              )}
              {mode === "register" && (
                <Input value={name} placeholder={t("sync.name")} onChange={(e) => setName(e.target.value)} autoComplete="name" />
              )}
              {mode !== "device" && (
                <Input type="email" value={email} placeholder={t("sync.email")} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
              )}
              {mode === "recover" && (
                <Input value={code} placeholder={t("sync.recoveryCode")} onChange={(e) => setCode(e.target.value)} className="font-mono text-xs" />
              )}
              {mode !== "device" && (
                <Input
                  type="password"
                  value={password}
                  placeholder={mode === "recover" ? t("sync.newPassword") : t("sync.password")}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                />
              )}
              {(mode === "register" || mode === "recover") && (
                <>
                  <Input type="password" value={password2} placeholder={t("sync.passwordAgain")} onChange={(e) => setPassword2(e.target.value)} autoComplete="new-password" />
                  <p className="text-xs text-muted">{t(mode === "register" ? "sync.passwordHint" : "sync.recoverHint", { count: MIN_PASSWORD })}</p>
                </>
              )}
              {mode === "register" && info?.signup === "invite" && !info.firstUser && (
                <Input value={invite} placeholder={t("sync.invite")} onChange={(e) => setInvite(e.target.value)} className="font-mono text-xs" />
              )}
              <ErrorLine error={error} />
              <div className="flex justify-end">
                <Button type="submit" variant="primary" disabled={busy || !server.trim()}>
                  {busy ? t("profiles.form.working") : t(`sync.submit.${mode}`)}
                </Button>
              </div>
            </form>
          </>
        )}
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------ signed in */

function StatusLine() {
  const { t } = useTranslation();
  const status = useSync((s) => s.status);
  if (!status) return null;
  const a = status.activity;
  return (
    <div className="flex flex-col gap-1 text-xs">
      <span className={cx("flex items-center gap-1.5", status.state === "error" && "text-danger", status.state === "offline" && "text-warning")}>
        <SyncIcon state={status.state} size={13} />
        {t(`sync.state.${status.state}`)}
        {status.lastSync && <span className="text-muted">· {t("sync.lastSync", { at: formatDateTime(status.lastSync) })}</span>}
      </span>
      {a && (
        <span className="text-muted">
          {t(`sync.activity.${a.kind}`)}
          {a.total ? ` · ${formatBytes(a.done ?? 0)} / ${formatBytes(a.total)}` : ""}
        </span>
      )}
      {status.error && <span className="selectable break-all text-danger">{errorText(status.error)}</span>}
    </div>
  );
}

export function SyncIcon({ state, size = 16 }: { state: string; size?: number }) {
  if (state === "syncing") return <RefreshCw size={size} className="animate-spin text-accent" />;
  if (state === "offline" || state === "error" || state === "signed_out") return <CloudOff size={size} className={state === "offline" ? "text-warning" : "text-danger"} />;
  if (state === "paused") return <Pause size={size} className="text-muted" />;
  return <Cloud size={size} className={state === "idle" ? "text-success" : "text-muted"} />;
}

function AccountBlock({ account }: { account: SyncAccount }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const status = useSync((s) => s.status);
  const [busy, setBusy] = useState(false);
  const paused = status?.config.paused ?? false;
  useEffect(() => localStorage.setItem(LAST_SERVER, account.server), [account.server]);
  const now = async (full: boolean) => {
    setBusy(true);
    try {
      await syncApi.syncNow(full);
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const rename = async () => {
    const name = await askText(t("sync.rename"), { initial: account.name });
    if (name == null) return;
    try {
      await syncApi.rename(name.trim());
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  const logout = async () => {
    if (!(await askConfirm(t("sync.logoutConfirm"), t("sync.logoutBody"), { confirmLabel: t("sync.logout") }))) return;
    await syncApi.logout();
  };
  return (
    <Card>
      <div className="flex items-start justify-between gap-4 px-5 py-4">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void rename()} className="truncate text-sm font-semibold hover:underline" title={t("sync.rename")}>
              {account.name || account.email}
            </button>
            {account.isAdmin && <Badge color="#6d5efc">{t("sync.admin.badge")}</Badge>}
          </div>
          <div className="selectable truncate text-xs text-muted">
            {account.email} · {account.server}
          </div>
          <div className="text-xs text-muted" title={t("sync.fingerprintHint")}>
            {t("sync.fingerprint")}: <span className="selectable font-mono">{account.fingerprint}</span>
          </div>
          {account.insecure && (
            <div className="flex items-center gap-1.5 text-xs text-warning">
              <AlertTriangle size={13} /> {t("sync.insecure")}
            </div>
          )}
          <StatusLine />
        </div>
        <div className="flex shrink-0 flex-col items-end gap-2">
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void now(false)} disabled={busy || status?.state === "syncing"}>
              <RefreshCw size={13} className={cx(busy && "animate-spin")} /> {t("sync.now")}
            </Button>
            <Button size="sm" onClick={() => void syncApi.saveConfig({ paused: !paused })}>
              {paused ? <Play size={13} /> : <Pause size={13} />} {paused ? t("sync.resume") : t("sync.pause")}
            </Button>
          </div>
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={() => void now(true)} disabled={busy} title={t("sync.fullHint")}>
              {t("sync.full")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void logout()}>
              <LogOut size={13} /> {t("sync.logout")}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}

function ApproveDevice() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [code, setCode] = useState("");
  const [found, setFound] = useState<{ device: { name: string; os: string }; fingerprint: string; publicKey: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lookup = async () => {
    setError(null);
    try {
      setFound(await syncApi.deviceLookup(code.trim()));
    } catch (e) {
      setError(errorText(e));
    }
  };
  const decide = async (ok: boolean) => {
    if (!found) return;
    try {
      if (ok) await syncApi.deviceApprove(code.trim(), found.publicKey);
      else await syncApi.deviceDeny(code.trim());
      toast(ok ? "success" : "info", ok ? t("sync.device.approved", { name: found.device.name }) : t("sync.device.denied"));
      setFound(null);
      setCode("");
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <div className="flex flex-col gap-3 px-5 py-4">
      <p className="text-xs text-muted">{t("sync.device.approveExplain")}</p>
      {!found ? (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void lookup();
          }}
        >
          <Input value={code} placeholder="XXXX-XXXX" onChange={(e) => setCode(e.target.value.toUpperCase())} className="w-40 font-mono tracking-widest" />
          <Button type="submit" disabled={code.replace(/[^A-Z0-9]/gi, "").length < 8}>
            {t("sync.device.lookup")}
          </Button>
        </form>
      ) : (
        <div className="flex flex-col gap-3 rounded-lg border border-line bg-panel-2 px-4 py-3">
          <div className="text-sm">
            <Laptop size={14} className="mr-1.5 inline" />
            {t("sync.device.asks", { name: found.device.name, os: found.device.os })}
          </div>
          <div className="text-xs text-muted">
            {t("sync.device.check")} <span className="selectable font-mono text-base text-fg">{found.fingerprint}</span>
          </div>
          <div className="flex gap-2">
            <Button variant="primary" size="sm" onClick={() => void decide(true)}>
              {t("sync.device.approve")}
            </Button>
            <Button size="sm" onClick={() => void decide(false)}>
              {t("sync.device.deny")}
            </Button>
          </div>
        </div>
      )}
      <ErrorLine error={error} />
    </div>
  );
}

const KINDS: { key: keyof SyncConfig; needs?: keyof SyncConfig }[] = [
  { key: "profiles" },
  { key: "browserData", needs: "profiles" },
  { key: "proxies" },
  { key: "extensions" },
  { key: "automation" },
  { key: "settings" },
];

function WhatToSync() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const config = useSync((s) => s.status?.config);
  if (!config) return null;
  const save = async (patch: Partial<SyncConfig>) => {
    try {
      await syncApi.saveConfig(patch);
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  return (
    <>
      {KINDS.map(({ key, needs }) => (
        <Field key={key} label={t(`sync.kinds.${key}`)} hint={t(`sync.kinds.${key}Hint`)}>
          <Switch checked={!!config[key] && (!needs || !!config[needs])} disabled={!!needs && !config[needs]} onChange={(v) => void save({ [key]: v })} />
        </Field>
      ))}
      <Field label={t("sync.skipped")} hint={t("sync.skippedHint", { count: config.skipProfiles.length })}>
        <Button size="sm" disabled={config.skipProfiles.length === 0} onClick={() => void save({ skipProfiles: [] })}>
          {t("sync.syncAll")}
        </Button>
      </Field>
    </>
  );
}

function Devices() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [list, setList] = useState<SyncDevice[] | null>(null);
  const load = useCallback(async () => {
    try {
      setList((await syncApi.devices()).devices);
    } catch (e) {
      toast("error", errorText(e));
    }
  }, [toast]);
  useEffect(() => void load(), [load]);
  const revoke = async (d: SyncDevice) => {
    if (!(await askConfirm(t("sync.devices.revokeConfirm", { name: d.name }), t("sync.devices.revokeBody"), { danger: true }))) return;
    try {
      await syncApi.revokeDevice(d.id);
      await load();
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  if (!list) return <div className="px-5 py-4 text-xs text-muted">{t("common.loading")}</div>;
  return (
    <ul className="divide-y divide-line">
      {list.map((d) => (
        <li key={d.id} className="flex items-center justify-between gap-4 px-5 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm">
              <Laptop size={14} className="text-muted" /> {d.name || "—"}
              {d.current && <Badge color="#10b981">{t("sync.devices.this")}</Badge>}
            </div>
            <div className="selectable mt-0.5 text-xs text-muted">
              {[d.os, d.lastIp, t("sync.devices.seen", { at: formatDateTime(d.lastSeen) })].filter(Boolean).join(" · ")}
            </div>
          </div>
          {!d.current && (
            <Button size="sm" variant="ghost" onClick={() => void revoke(d)}>
              {t("sync.devices.revoke")}
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

function Usage() {
  const { t } = useTranslation();
  const [u, setU] = useState<SyncUsage | null>(null);
  const lastSync = useSync((s) => s.status?.lastSync);
  useEffect(() => {
    syncApi.usage().then(setU, () => setU(null));
  }, [lastSync]);
  if (!u) return null;
  const pct = u.quotaBytes > 0 ? Math.min(100, (u.bytes / u.quotaBytes) * 100) : 0;
  return (
    <Field
      label={t("sync.usage.title")}
      hint={
        u.quotaBytes > 0
          ? t("sync.usage.of", { used: formatBytes(u.bytes), quota: formatBytes(u.quotaBytes), count: u.objects })
          : t("sync.usage.noQuota", { used: formatBytes(u.bytes), count: u.objects })
      }
    >
      {u.quotaBytes > 0 && (
        <div className="h-2 w-40 overflow-hidden rounded-full bg-panel-2">
          <div className={cx("h-full rounded-full", pct > 90 ? "bg-danger" : "bg-accent")} style={{ width: `${pct}%` }} />
        </div>
      )}
    </Field>
  );
}

function Conflicts() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const count = useSync((s) => s.status?.conflicts ?? 0);
  const [list, setList] = useState<SyncConflict[]>([]);
  const load = useCallback(() => syncApi.conflicts().then(setList, () => setList([])), []);
  useEffect(() => void load(), [load, count]);
  const restore = async (c: SyncConflict) => {
    if (!(await askConfirm(t("sync.conflicts.useOtherConfirm", { name: c.name || c.objectId }), t("sync.conflicts.useOtherBody")))) return;
    try {
      await syncApi.restoreVersion(c.kind, c.objectId, c.otherVersion, c.team);
      await syncApi.clearConflicts(c.id);
      await load();
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  if (list.length === 0) return <div className="px-5 py-4 text-xs text-muted">{t("sync.conflicts.none")}</div>;
  return (
    <ul className="divide-y divide-line">
      {list.map((c) => (
        <li key={c.id} className="flex items-center justify-between gap-4 px-5 py-3">
          <div className="min-w-0 text-sm">
            <div className="truncate">
              <span className="font-medium">{c.name || c.objectId}</span> <span className="text-xs text-muted">· {t(`sync.objectKinds.${c.kind}`, { defaultValue: c.kind })}</span>
              {c.teamName && <span className="text-xs text-accent"> · {c.teamName}</span>}
            </div>
            <div className="mt-0.5 text-xs text-muted">
              {c.fields.filter(Boolean).length > 0
                ? t("sync.conflicts.fields", { fields: c.fields.filter(Boolean).join(", ") })
                : t("sync.conflicts.whole")}{" "}
              · {t(c.kept === "local" ? "sync.conflicts.keptLocal" : "sync.conflicts.keptRemote", { by: c.by || "—" })} · {formatDateTime(c.at)}
            </div>
          </div>
          <div className="flex shrink-0 gap-1">
            <Button size="sm" variant="ghost" onClick={() => void restore(c)} title={t("sync.conflicts.useOtherHint")}>
              {t("sync.conflicts.useOther")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void syncApi.clearConflicts(c.id).then(load)}>
              {t("sync.conflicts.dismiss")}
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function RestorePoints() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [list, setList] = useState<SyncSnapshot[] | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => syncApi.snapshots().then((r) => setList(r.snapshots), () => setList([])), []);
  useEffect(() => void load(), [load]);
  const create = async () => {
    const label = await askText(t("sync.snapshots.create"), { placeholder: t("sync.snapshots.labelPlaceholder"), allowEmpty: true });
    if (label == null) return;
    setBusy(true);
    try {
      await syncApi.createSnapshot(label.trim());
      await load();
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const restore = async (s: SyncSnapshot) => {
    if (!(await askConfirm(t("sync.snapshots.restoreConfirm", { at: formatDateTime(s.createdAt) }), t("sync.snapshots.restoreBody"), { danger: true }))) return;
    setBusy(true);
    try {
      const r = await syncApi.restoreSnapshot(s.id);
      toast("success", t("sync.snapshots.restored", { count: r.restored }));
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (s: SyncSnapshot) => {
    try {
      await syncApi.deleteSnapshot(s.id);
      await load();
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  return (
    <>
      <div className="flex items-center justify-between gap-4 border-b border-line px-5 py-3">
        <p className="text-xs text-muted">{t("sync.snapshots.explain")}</p>
        <Button size="sm" className="shrink-0 whitespace-nowrap" onClick={() => void create()} disabled={busy}>
          {t("sync.snapshots.create")}
        </Button>
      </div>
      {list && list.length === 0 && <div className="px-5 py-4 text-xs text-muted">{t("sync.snapshots.none")}</div>}
      <ul className="max-h-72 divide-y divide-line overflow-y-auto">
        {list?.map((s) => (
          <li key={s.id} className="flex items-center justify-between gap-4 px-5 py-2.5">
            <div className="min-w-0 text-sm">
              <div className="truncate">
                {s.label || (s.auto ? t("sync.snapshots.auto") : t("sync.snapshots.manual"))}
                {s.auto && <span className="ml-2 text-xs text-muted">{t("sync.snapshots.autoTag")}</span>}
              </div>
              <div className="text-xs text-muted">
                {formatDateTime(s.createdAt)} · {t("sync.snapshots.objects", { count: s.objects })}
                {s.createdBy && ` · ${s.createdBy}`}
              </div>
            </div>
            <div className="flex shrink-0 gap-1">
              <Button size="sm" variant="ghost" onClick={() => void restore(s)} disabled={busy}>
                {t("sync.snapshots.restore")}
              </Button>
              {!s.auto && (
                <IconButton label={t("common.delete")} onClick={() => void remove(s)}>
                  <Trash2 size={13} />
                </IconButton>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

function Activity() {
  const { t } = useTranslation();
  const profiles = useProfiles((s) => s.profiles);
  const groups = useProfiles((s) => s.library.groups);
  const [items, setItems] = useState<SyncActivityItem[]>([]);
  // The server only knows ids; the names are here.
  const nameOf = (a: SyncActivityItem) => {
    if (a.kind === "profile" || a.kind === "preview" || a.kind === "data") return profiles[a.objectId]?.name ?? "";
    if (a.kind === "group") return groups.find((g) => g.id === a.objectId)?.name ?? "";
    return (a.detail?.label as string | undefined) ?? "";
  };
  const lastSync = useSync((s) => s.status?.lastSync);
  useEffect(() => {
    syncApi.activity().then((r) => setItems(r.items.slice(0, 50)), () => setItems([]));
  }, [lastSync]);
  if (items.length === 0) return <div className="px-5 py-4 text-xs text-muted">{t("sync.activityLog.none")}</div>;
  return (
    <ul className="max-h-72 divide-y divide-line overflow-y-auto text-xs">
      {items.map((a) => (
        <li key={a.seq} className="flex items-center justify-between gap-4 px-5 py-2">
          <span className="min-w-0 truncate">
            <span className="font-medium">{t(`sync.activityLog.actions.${a.action}`, { defaultValue: a.action })}</span>{" "}
            {t(`sync.objectKinds.${a.kind}`, { defaultValue: a.kind })}{" "}
            <span className="text-muted">{nameOf(a)}</span>
          </span>
          <span className="shrink-0 text-muted">
            {[a.device, formatDateTime(a.at)].filter(Boolean).join(" · ")}
          </span>
        </li>
      ))}
    </ul>
  );
}

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [current, setCurrent] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [others, setOthers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (pw.length < MIN_PASSWORD) return setError(t("sync.errors.short", { count: MIN_PASSWORD }));
    if (pw !== pw2) return setError(t("profiles.form.errors.passwordMatch"));
    setBusy(true);
    setError(null);
    try {
      await syncApi.changePassword(current, pw, others);
      toast("success", t("sync.passwordChanged"));
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={!busy}
      title={t("sync.changePassword")}
      width="max-w-md"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={() => void run()} disabled={busy || !current || !pw}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Input type="password" value={current} placeholder={t("sync.currentPassword")} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
        <Input type="password" value={pw} placeholder={t("sync.newPassword")} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" />
        <Input type="password" value={pw2} placeholder={t("sync.passwordAgain")} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" />
        <Checkbox checked={others} onChange={setOthers} label={t("sync.signOutOthers")} />
        <p className="text-xs text-muted">{t("sync.passwordChangeHint")}</p>
        <ErrorLine error={error} />
      </div>
    </Dialog>
  );
}

function DeleteAccountDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await syncApi.deleteAccount(pw);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      dismissable={!busy}
      title={t("sync.deleteAccount")}
      width="max-w-md"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="danger" onClick={() => void run()} disabled={busy || !pw}>
            {t("sync.deleteAccount")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted">{t("sync.deleteAccountBody")}</p>
        <Input type="password" value={pw} placeholder={t("sync.password")} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" />
        <ErrorLine error={error} />
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------ admin */

function Admin({ me }: { me: SyncAccount }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [invites, setInvites] = useState<AdminInvite[]>([]);
  const [signup, setSignup] = useState<"open" | "invite" | "closed">("invite");
  const [newCode, setNewCode] = useState<string | null>(null);
  const { copied, copy } = useCopy();
  const load = useCallback(async () => {
    try {
      const [u, i, s] = await Promise.all([
        syncApi.admin<{ users: AdminUser[] }>("GET", "/admin/users"),
        syncApi.admin<{ invites: AdminInvite[] }>("GET", "/admin/invites"),
        syncApi.admin<{ signup: "open" | "invite" | "closed" | "first" }>("GET", "/admin/settings"),
      ]);
      setUsers(u.users);
      setInvites(i.invites);
      setSignup(s.signup === "first" ? "open" : s.signup);
    } catch (e) {
      toast("error", errorText(e));
    }
  }, [toast]);
  useEffect(() => void load(), [load]);
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await load();
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  const invite = async () => {
    const note = await askText(t("sync.admin.newInvite"), { placeholder: t("sync.admin.inviteNote"), allowEmpty: true });
    if (note == null) return;
    await act(async () => {
      const r = await syncApi.admin<{ code: string }>("POST", "/admin/invites", { note: note.trim(), days: 7 });
      setNewCode(r.code);
    });
  };
  const removeUser = async (u: AdminUser) => {
    if (!(await askConfirm(t("sync.admin.deleteConfirm", { email: u.email }), t("sync.admin.deleteBody"), { danger: true }))) return;
    await act(() => syncApi.admin("DELETE", `/admin/users/${u.id}`));
  };
  return (
    <>
      <Field label={t("sync.admin.signup")} hint={t(`sync.admin.signupHint.${signup}`)}>
        <Select
          value={signup}
          onChange={(v) => void act(() => syncApi.admin("PATCH", "/admin/settings", { signup: v }))}
          options={(["open", "invite", "closed"] as const).map((v) => ({ value: v, label: t(`sync.admin.signupModes.${v}`) }))}
        />
      </Field>
      <div className="border-b border-line px-5 py-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-sm font-medium">{t("sync.admin.invites")}</span>
          <Button size="sm" onClick={() => void invite()}>
            <UserPlus size={13} /> {t("sync.admin.newInvite")}
          </Button>
        </div>
        {newCode && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-accent/40 bg-accent/10 px-3 py-2">
            <span className="selectable font-mono text-sm">{newCode}</span>
            <span className="flex items-center gap-2 text-xs text-muted">
              {t("sync.admin.inviteOnce")}
              <IconButton label={t("common.copy")} onClick={() => void copy(newCode)}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </IconButton>
            </span>
          </div>
        )}
        {invites.length === 0 ? (
          <p className="text-xs text-muted">{t("sync.admin.noInvites")}</p>
        ) : (
          <ul className="divide-y divide-line text-xs">
            {invites.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-3 py-1.5">
                <span className="min-w-0 truncate">
                  {i.note || "—"} · {formatDateTime(i.createdAt)}
                </span>
                <span className="flex shrink-0 items-center gap-2 text-muted">
                  {i.usedBy
                    ? t("sync.admin.usedBy", { email: i.usedBy })
                    : i.expiresAt * 1000 < Date.now()
                      ? t("sync.admin.expired")
                      : t("sync.admin.until", { at: formatDateTime(new Date(i.expiresAt * 1000).toISOString()) })}
                  {!i.usedBy && (
                    <IconButton label={t("common.delete")} onClick={() => void act(() => syncApi.admin("DELETE", `/admin/invites/${i.id}`))}>
                      <Trash2 size={12} />
                    </IconButton>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="px-5 py-3">
        <div className="mb-2 text-sm font-medium">{t("sync.admin.users", { count: users.length })}</div>
        <ul className="divide-y divide-line text-xs">
          {users.map((u) => (
            <li key={u.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <div className={cx("truncate text-sm", u.disabled && "text-muted line-through")}>
                  {u.name || u.email} {u.isAdmin && <Badge color="#6d5efc">{t("sync.admin.badge")}</Badge>}
                </div>
                <div className="selectable truncate text-muted">
                  {u.email} · {formatBytes(u.bytes)} · {t("sync.admin.devices", { count: u.devices })}
                  {u.lastSeen && ` · ${formatDateTime(u.lastSeen)}`}
                </div>
              </div>
              {u.id !== me.userId && (
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="ghost" onClick={() => void act(() => syncApi.admin("PATCH", `/admin/users/${u.id}`, { isAdmin: !u.isAdmin }))}>
                    {u.isAdmin ? t("sync.admin.unmakeAdmin") : t("sync.admin.makeAdmin")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void act(() => syncApi.admin("PATCH", `/admin/users/${u.id}`, { disabled: !u.disabled }))}>
                    {u.disabled ? t("sync.admin.enable") : t("sync.admin.disable")}
                  </Button>
                  <IconButton label={t("common.delete")} onClick={() => void removeUser(u)}>
                    <Trash2 size={13} />
                  </IconButton>
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

/* ------------------------------------------------------------ page */

export function SyncSettings() {
  const { t } = useTranslation();
  const status = useSync((s) => s.status);
  const [dialog, setDialog] = useState<"password" | "delete" | null>(null);
  useEffect(() => wireSync(), []);
  const account = status?.account;
  return (
    <section id="settings-sync" className="scroll-mt-4 space-y-4">
      <h2 className="px-1 text-xs font-semibold uppercase tracking-wide text-muted">{t("settings.sections.sync")}</h2>
      {!account && status?.vaultLocked ? (
        <Card className="px-5 py-4 text-sm">
          <div className="font-medium">{t("sync.vaultLocked")}</div>
          <p className="mt-1 text-xs text-muted">{t("sync.vaultLockedHint")}</p>
          <Button size="sm" className="mt-3" onClick={() => useApp.getState().navigate("settings", "security")}>
            {t("security.open")}
          </Button>
        </Card>
      ) : !account ? (
        <>
          {status?.state === "signed_out" && status.error && (
            <p className="rounded-lg bg-warning/10 px-3 py-2 text-xs text-warning">{t("sync.signedOutRemotely")}</p>
          )}
          <SignedOut />
        </>
      ) : (
        <>
          <AccountBlock account={account} />
          <Block title={t("sync.what")}>
            <WhatToSync />
            <Usage />
          </Block>
          <Block title={t("sync.device.approveTitle")}>
            <ApproveDevice />
          </Block>
          <Block title={t("sync.devices.title")}>
            <Devices />
          </Block>
          <Block title={t("sync.conflicts.title", { count: status.conflicts })} actions={
            status.conflicts > 0 ? (
              <Button size="sm" variant="ghost" onClick={() => void syncApi.clearConflicts()}>
                {t("sync.conflicts.dismissAll")}
              </Button>
            ) : undefined
          }>
            <Conflicts />
          </Block>
          <Block title={t("sync.snapshots.title")}>
            <RestorePoints />
          </Block>
          <Block title={t("sync.activityLog.title")}>
            <Activity />
          </Block>
          <Block title={t("sync.security")}>
            <Field label={t("sync.changePassword")} hint={t("sync.changePasswordHint")}>
              <Button size="sm" onClick={() => setDialog("password")}>
                <KeyRound size={13} /> {t("sync.changePassword")}
              </Button>
            </Field>
            <Field label={t("sync.deleteAccount")} hint={t("sync.deleteAccountHint")}>
              <Button size="sm" variant="danger" onClick={() => setDialog("delete")}>
                {t("sync.deleteAccount")}
              </Button>
            </Field>
          </Block>
          {account.isAdmin && (
            <Block title={t("sync.admin.title")}>
              <Admin me={account} />
            </Block>
          )}
        </>
      )}
      {dialog === "password" && <PasswordDialog onClose={() => setDialog(null)} />}
      {dialog === "delete" && <DeleteAccountDialog onClose={() => setDialog(null)} />}
    </section>
  );
}

/** The first sync on this device: what to do with the profiles already here. */
export function SyncSetupDialog() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const status = useSync((s) => s.status);
  const recoveryCode = useSync((s) => s.recoveryCode);
  const [busy, setBusy] = useState(false);
  useEffect(() => wireSync(), []);
  // The recovery code first: it is shown only once.
  if (recoveryCode)
    return (
      <RecoveryCodeDialog
        code={recoveryCode}
        onClose={() => {
          useSync.setState({ recoveryCode: null });
          if (status?.account) toast("success", t("sync.signedIn", { email: status.account.email }));
        }}
      />
    );
  if (status?.state !== "setup" || !status.account) return null;
  const choose = async (upload: boolean) => {
    setBusy(true);
    try {
      await syncApi.firstChoice(upload);
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={() => undefined} dismissable={false} title={t("sync.setup.title")} width="max-w-md">
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-muted">{t("sync.setup.body", { email: status.account.email })}</p>
        <button
          type="button"
          disabled={busy}
          onClick={() => void choose(true)}
          className="rounded-xl border border-accent/50 bg-accent/10 px-4 py-3 text-left hover:bg-accent/15"
        >
          <div className="font-medium">{t("sync.setup.upload")}</div>
          <div className="mt-0.5 text-xs text-muted">{t("sync.setup.uploadHint")}</div>
        </button>
        <button type="button" disabled={busy} onClick={() => void choose(false)} className="rounded-xl border border-line px-4 py-3 text-left hover:bg-panel-2">
          <div className="font-medium">{t("sync.setup.keep")}</div>
          <div className="mt-0.5 text-xs text-muted">{t("sync.setup.keepHint")}</div>
        </button>
        {busy && (
          <p className="flex items-center gap-2 text-xs text-muted">
            <RefreshCw size={12} className="animate-spin" /> {t("sync.state.syncing")}
          </p>
        )}
      </div>
    </Dialog>
  );
}
