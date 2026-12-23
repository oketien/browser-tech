/**
 * Every dialog the profiles page opens, shown from one place by the store's
 * `dialog` value.
 */
import { ConnectCodeDialog } from "@/components/automation/ConnectCodeDialog";
import { AssignExtensionsDialog, GroupExtensionsDialog } from "@/components/extensions/ExtensionDialogs";
import { open as openFile, save as saveFile } from "@tauri-apps/plugin-dialog";
import { ArrowDown, ArrowUp, FileArchive, Lock, Pencil, Plus, Trash2, Upload } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm, askText } from "@/components/Prompt";
import { AssignProxiesDialog } from "@/components/proxies/AssignProxiesDialog";
import { ImportOtherDialog } from "@/components/profiles/ImportOtherDialog";
import { ProfileForm } from "@/components/profiles/ProfileForm";
import { Badge, Button, Checkbox, ColorPicker, Dialog, Input, Segmented, Select, Switch, SWATCHES, cx } from "@/components/ui";
import { formatBytes, useBrowsers } from "@/lib/browsers";
import i18n from "@/lib/i18n";
import type { EngineId } from "@/lib/ipc";
import {
  type ArchiveInfo,
  type Bookmark,
  defaultSettings,
  deleteProfiles,
  errorCode,
  errorText,
  formatDateTime,
  parseProxy,
  profilesApi,
  type ProxySettings,
  type Template,
  unopenedText,
  useProfiles,
} from "@/lib/profiles";
import { useApp } from "@/lib/store";

function close() {
  useProfiles.getState().openDialog(null);
}

function toast(kind: "success" | "error" | "info", m: string) {
  useApp.getState().toast(kind, m);
}

/* ------------------------------------------------------------ unlock */

function UnlockDialog({ id, then }: { id: string; then?: () => void }) {
  const { t } = useTranslation();
  const p = useProfiles((s) => s.profiles[id]);
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!p) return null;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await profilesApi.unlock(id, pw);
      close();
      then?.();
    } catch (e) {
      setError(errorCode(e) === "wrong_password" ? t("profiles.password.wrong") : errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={close}
      title={t("profiles.password.unlockTitle", { name: p.name })}
      width="max-w-sm"
      footer={
        <>
          <Button onClick={close}>{t("common.cancel")}</Button>
          <Button variant="primary" onClick={submit} disabled={!pw || busy}>
            {t("profiles.password.unlock")}
          </Button>
        </>
      }
    >
      <Input
        autoFocus
        type="password"
        className="w-full"
        value={pw}
        placeholder={t("profiles.password.placeholder")}
        onChange={(e) => setPw(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && pw && void submit()}
      />
      {p.lock?.hint && <p className="mt-2 text-xs text-muted">{t("profiles.password.hintShown", { hint: p.lock.hint })}</p>}
      {error && <p className="mt-2 text-sm text-danger">{error}</p>}
    </Dialog>
  );
}

/* ------------------------------------------------------------ password */

function PasswordDialog({ id }: { id: string }) {
  const { t } = useTranslation();
  const p = useProfiles((s) => s.profiles[id]);
  const [current, setCurrent] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [hint, setHint] = useState(p?.lock?.hint ?? "");
  const [encrypt, setEncrypt] = useState(p?.lock?.encryptData ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!p) return null;
  const run = async (remove: boolean) => {
    if (!remove && pw !== pw2) {
      setError(t("profiles.form.errors.passwordMatch"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await profilesApi.setPassword({ id, current: current || null, password: remove ? null : pw, hint, encryptData: encrypt });
      toast("success", remove ? t("profiles.password.removed") : t("profiles.password.saved"));
      close();
    } catch (e) {
      const c = errorCode(e);
      setError(c === "wrong_password" ? t("profiles.password.wrong") : c === "password_required" ? t("profiles.password.needCurrent") : errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={close}
      dismissable={!busy}
      title={p.locked ? t("profiles.password.changeTitle", { name: p.name }) : t("profiles.password.setTitle", { name: p.name })}
      width="max-w-md"
      footer={
        <>
          {p.locked && (
            <Button variant="danger" onClick={() => run(true)} disabled={busy} className="mr-auto">
              {t("profiles.password.remove")}
            </Button>
          )}
          <Button onClick={close} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={() => run(false)} disabled={busy || !pw}>
            {busy ? t("profiles.form.working") : t("common.save")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted">{t("profiles.password.explain")}</p>
        {p.sealed && (
          <label className="text-sm">
            {t("profiles.password.current")}
            <Input type="password" className="mt-1 w-full" value={current} onChange={(e) => setCurrent(e.target.value)} autoFocus />
          </label>
        )}
        <label className="text-sm">
          {t("profiles.password.new")}
          <Input type="password" autoComplete="new-password" className="mt-1 w-full" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus={!p.sealed} />
        </label>
        <label className="text-sm">
          {t("profiles.password.repeat")}
          <Input type="password" autoComplete="new-password" className="mt-1 w-full" value={pw2} onChange={(e) => setPw2(e.target.value)} />
        </label>
        <label className="text-sm">
          {t("profiles.password.hint")}
          <Input className="mt-1 w-full" value={hint} onChange={(e) => setHint(e.target.value)} />
        </label>
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm">{t("profiles.password.encryptData")}</div>
            <div className="text-xs text-muted">{t("profiles.password.encryptDataHint")}</div>
          </div>
          <Switch checked={encrypt} onChange={setEncrypt} />
        </div>
        <p className="text-xs text-warning">{t("profiles.password.noRecovery")}</p>
        {error && <p className="text-sm text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------ bulk edit */

type BulkField = "group" | "status" | "tagsAdd" | "tagsRemove" | "proxy" | "locale" | "timezone" | "geolocation" | "startUrls" | "browserVersion" | "privacy" | "allowDirect";

function BulkEditDialog({ ids }: { ids: string[] }) {
  const { t } = useTranslation();
  const library = useProfiles((s) => s.library);
  const profiles = useProfiles((s) => s.profiles);
  const installed = useBrowsers((s) => s.installed);
  const [on, setOn] = useState<Record<BulkField, boolean>>({} as Record<BulkField, boolean>);
  const [groupId, setGroupId] = useState("");
  const [statusId, setStatusId] = useState("");
  const [tagsAdd, setTagsAdd] = useState("");
  const [tagsRemove, setTagsRemove] = useState("");
  const [proxyText, setProxyText] = useState("");
  const [proxyMode, setProxyMode] = useState<"one" | "list" | "none">("one");
  const [locale, setLocale] = useState({ mode: "auto" as "auto" | "manual", value: "" });
  const [tz, setTz] = useState({ mode: "auto" as "auto" | "manual", value: "" });
  const [geo, setGeo] = useState<"auto" | "block">("auto");
  const [urls, setUrls] = useState("");
  const [version, setVersion] = useState("");
  const [ephemeral, setEphemeral] = useState(false);
  const [allowDirect, setAllowDirect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const engines = useMemo(() => new Set(ids.map((id) => profiles[id]?.engine).filter(Boolean)), [ids, profiles]);
  const oneEngine = engines.size === 1 ? ([...engines][0] as EngineId) : null;
  const toggle = (f: BulkField) => (v: boolean) => setOn((x) => ({ ...x, [f]: v }));

  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      const set: Record<string, unknown> = {};
      if (on.group) set.groupId = groupId || null;
      if (on.status) set.statusId = statusId || null;
      if (on.locale) set.locale = locale;
      if (on.timezone) set.timezone = tz;
      if (on.geolocation) set.geolocation = { ...defaultSettings().geolocation, mode: geo };
      if (on.startUrls) set.startUrls = urls.split("\n").map((u) => u.trim()).filter(Boolean);
      if (on.browserVersion) set.browserVersion = version || null;
      if (on.privacy) set.ephemeral = ephemeral;
      if (on.allowDirect) set.allowDirect = allowDirect;
      const split = (x: string) => x.split(",").map((y) => y.trim()).filter(Boolean);
      let updated = 0;
      let skipped = 0;
      if (on.proxy && proxyMode === "list") {
        // One proxy per line, given out in turn.
        const lines = proxyText.split("\n").map((l) => l.trim()).filter(Boolean);
        const parsed = lines.map(parseProxy);
        if (!parsed.length || parsed.some((p) => !p)) throw new Error(t("profiles.form.errors.proxyParse"));
        for (const [i, id] of ids.entries()) {
          const proxy = { ...defaultSettings().proxy, ...(parsed[i % parsed.length] as Partial<ProxySettings>) };
          const r = await profilesApi.bulkUpdate([id], { set: { ...set, proxy }, tagsAdd: on.tagsAdd ? split(tagsAdd) : [], tagsRemove: on.tagsRemove ? split(tagsRemove) : [] });
          updated += r.updated.length;
          skipped += r.skipped.length;
        }
      } else {
        if (on.proxy) {
          if (proxyMode === "none") set.proxy = defaultSettings().proxy;
          else {
            const parsed = parseProxy(proxyText);
            if (!parsed) throw new Error(t("profiles.form.errors.proxyParse"));
            set.proxy = { ...defaultSettings().proxy, ...parsed };
          }
        }
        const r = await profilesApi.bulkUpdate(ids, { set, tagsAdd: on.tagsAdd ? split(tagsAdd) : [], tagsRemove: on.tagsRemove ? split(tagsRemove) : [] });
        updated = r.updated.length;
        skipped = r.skipped.length;
      }
      toast("success", t("profiles.toast.bulkUpdated", { count: updated }));
      if (skipped) toast("info", t("profiles.toast.skippedLocked", { count: skipped }));
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const line = (f: BulkField, label: string, children: React.ReactNode) => (
    <div key={f} className="grid grid-cols-[170px_1fr] items-start gap-3 border-b border-line py-2.5 last:border-b-0">
      <Checkbox checked={!!on[f]} onChange={toggle(f)} label={label} className="pt-1.5" />
      <div className={cx("min-w-0", !on[f] && "pointer-events-none opacity-40")}>{children}</div>
    </div>
  );

  return (
    <Dialog
      open
      onClose={close}
      dismissable={!busy}
      title={t("profiles.bulk.title", { count: ids.length })}
      width="max-w-2xl"
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={apply} disabled={busy || !Object.values(on).some(Boolean)}>
            {t("profiles.bulk.apply")}
          </Button>
        </>
      }
    >
      <p className="mb-2 text-xs text-muted">{t("profiles.bulk.explain")}</p>
      {line("group", t("profiles.form.group"), <>
        <Select className="w-full" value={groupId} onChange={setGroupId} options={[{ value: "", label: t("profiles.scope.ungrouped") }, ...library.groups.map((g) => ({ value: g.id, label: g.name }))]} />
      </>)}
      {line("status", t("profiles.form.status"), <>
        <Select className="w-full" value={statusId} onChange={setStatusId} options={[{ value: "", label: t("profiles.form.noStatus") }, ...library.statuses.map((s) => ({ value: s.id, label: s.name }))]} />
      </>)}
      {line("tagsAdd", t("profiles.bulk.tagsAdd"), <>
        <Input className="w-full" value={tagsAdd} placeholder="tag1, tag2" onChange={(e) => setTagsAdd(e.target.value)} />
      </>)}
      {line("tagsRemove", t("profiles.bulk.tagsRemove"), <>
        <Input className="w-full" value={tagsRemove} placeholder="tag1, tag2" onChange={(e) => setTagsRemove(e.target.value)} />
      </>)}
      {line("proxy", t("profiles.form.tabs.proxy"), <>
        <Segmented
          value={proxyMode}
          onChange={setProxyMode}
          options={[
            { value: "one", label: t("profiles.bulk.proxyOne") },
            { value: "list", label: t("profiles.bulk.proxyList") },
            { value: "none", label: t("profiles.bulk.proxyNone") },
          ]}
        />
        {proxyMode !== "none" &&
          (proxyMode === "one" ? (
            <Input className="mt-2 w-full" value={proxyText} placeholder="socks5://user:pass@1.2.3.4:1080" onChange={(e) => setProxyText(e.target.value)} />
          ) : (
            <textarea
              className="mt-2 h-28 w-full rounded-lg border border-line bg-panel px-3 py-2 font-mono text-xs outline-none focus:border-accent"
              value={proxyText}
              placeholder={"1.2.3.4:8080:user:pass\nsocks5://5.6.7.8:1080"}
              onChange={(e) => setProxyText(e.target.value)}
            />
          ))}
        {proxyMode === "list" && <p className="mt-1 text-xs text-muted">{t("profiles.bulk.proxyListHint")}</p>}
      </>)}
      {line("locale", t("profiles.form.locale"), <>
        <div className="flex gap-2">
          <Segmented value={locale.mode} onChange={(mode) => setLocale({ ...locale, mode })} options={[{ value: "auto", label: t("profiles.form.auto") }, { value: "manual", label: t("profiles.form.manual") }]} />
          {locale.mode === "manual" && <Input className="flex-1" value={locale.value} placeholder="vi-VN" onChange={(e) => setLocale({ ...locale, value: e.target.value })} />}
        </div>
      </>)}
      {line("timezone", t("profiles.form.timezone"), <>
        <div className="flex gap-2">
          <Segmented value={tz.mode} onChange={(mode) => setTz({ ...tz, mode })} options={[{ value: "auto", label: t("profiles.form.auto") }, { value: "manual", label: t("profiles.form.manual") }]} />
          {tz.mode === "manual" && <Input className="flex-1" value={tz.value} placeholder="Asia/Ho_Chi_Minh" onChange={(e) => setTz({ ...tz, value: e.target.value })} />}
        </div>
      </>)}
      {line("geolocation", t("profiles.form.geolocation"), <>
        <Segmented value={geo} onChange={setGeo} options={[{ value: "auto", label: t("profiles.form.auto") }, { value: "block", label: t("profiles.form.block") }]} />
      </>)}
      {line("startUrls", t("profiles.form.startUrls"), <>
        <textarea className="h-20 w-full rounded-lg border border-line bg-panel px-3 py-2 font-mono text-xs outline-none focus:border-accent" value={urls} onChange={(e) => setUrls(e.target.value)} />
      </>)}
      {oneEngine &&
        line("browserVersion", t("profiles.form.version"), <>
          <Select
            className="w-full"
            value={version}
            onChange={setVersion}
            options={[{ value: "", label: t("profiles.form.versionDefaultShort") }, ...installed.filter((b) => b.engine === oneEngine && b.healthy).map((b) => ({ value: b.id, label: b.id }))]}
          />
        </>)}
      {line("privacy", t("profiles.form.ephemeral"), <>
        <Switch checked={ephemeral} onChange={setEphemeral} />
      </>)}
      {line("allowDirect", t("profiles.guard.allowDirect"), <>
        <Switch checked={allowDirect} onChange={setAllowDirect} label={t("profiles.guard.allowDirect")} />
      </>)}
      {error && <p className="mt-2 text-sm text-danger">{error}</p>}
    </Dialog>
  );
}

/* ------------------------------------------------------------ clone */

function CloneDialog({ id }: { id: string }) {
  const { t } = useTranslation();
  const p = useProfiles((s) => s.profiles[id]);
  const [count, setCount] = useState(1);
  const [pattern, setPattern] = useState("");
  const [copyData, setCopyData] = useState(false);
  const [newFp, setNewFp] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!p) return null;
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const namePattern = pattern.trim() || (count === 1 ? t("profiles.clone.defaultName") : t("profiles.clone.defaultNameMany"));
      const r = await profilesApi.clone({ id, count, namePattern, copyData, newFingerprint: newFp });
      toast(r.error ? "error" : "success", r.error ? t("profiles.toast.createPartial", { done: r.ids.length, total: count, message: r.error }) : t("profiles.toast.cloned", { count: r.ids.length }));
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={close}
      dismissable={!busy}
      title={t("profiles.clone.title", { name: p.name })}
      width="max-w-md"
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={run} disabled={busy}>
            {busy ? t("profiles.form.working") : t("profiles.clone.run")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <label className="text-sm">
          {t("profiles.form.count")}
          <Input type="number" min={1} max={100} className="mt-1 w-28" value={count} onChange={(e) => setCount(Math.max(1, Math.min(100, Number(e.target.value) || 1)))} />
        </label>
        <label className="text-sm">
          {t("profiles.clone.pattern")}
          <Input className="mt-1 w-full" value={pattern} placeholder={count === 1 ? t("profiles.clone.defaultName") : t("profiles.clone.defaultNameMany")} onChange={(e) => setPattern(e.target.value)} />
          <span className="mt-1 block text-[11px] text-muted">{t("profiles.form.patternHelp")}</span>
        </label>
        <Checkbox checked={newFp} onChange={setNewFp} label={t("profiles.clone.newFingerprint")} />
        {!newFp && <p className="-mt-1 text-xs text-warning">{t("profiles.clone.sameFingerprintWarning")}</p>}
        <Checkbox checked={copyData} onChange={setCopyData} label={t("profiles.clone.copyData")} />
        <p className="-mt-1 text-xs text-muted">{t("profiles.clone.copyDataHint")}</p>
        {error && <p className="text-sm text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------ export / import */

function ExportDialog({ ids }: { ids: string[] }) {
  const { t } = useTranslation();
  const profiles = useProfiles((s) => s.profiles);
  const [includeData, setIncludeData] = useState(true);
  const [protect, setProtect] = useState(false);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (protect && (pw.length < 4 || pw !== pw2)) {
      setError(pw !== pw2 ? t("profiles.form.errors.passwordMatch") : t("profiles.export.shortPassword"));
      return;
    }
    const first = profiles[ids[0]]?.name ?? "profiles";
    const path = await saveFile({
      defaultPath: `${ids.length === 1 ? first.replace(/[\\/:*?"<>|]/g, "_") : `profiles-${ids.length}`}.camou`,
      filters: [{ name: "Camou Manager", extensions: ["camou"] }],
    });
    if (!path) return;
    setBusy(true);
    setError(null);
    try {
      const r = await profilesApi.exportFile({ ids, path, password: protect ? pw : null, includeData });
      toast("success", t("profiles.export.done", { count: r.profiles, size: formatBytes(r.bytes) }));
      if (r.sealed) toast("error", t("profiles.export.sealed", { count: r.sealed }));
      close();
    } catch (e) {
      if (errorCode(e) === "locked") setError(t("profiles.export.unlockFirst"));
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={close}
      dismissable={!busy}
      title={t("profiles.export.title", { count: ids.length })}
      width="max-w-md"
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={run} disabled={busy}>
            <FileArchive size={14} /> {busy ? t("profiles.form.working") : t("profiles.export.run")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted">{t("profiles.export.explain")}</p>
        <Checkbox checked={includeData} onChange={setIncludeData} label={t("profiles.export.includeData")} />
        <p className="-mt-1 text-xs text-muted">{t("profiles.export.includeDataHint")}</p>
        <Checkbox checked={protect} onChange={setProtect} label={t("profiles.export.protect")} />
        {!protect && <p className="-mt-1 text-xs text-warning">{t("profiles.export.plainSecrets")}</p>}
        {protect && (
          <div className="grid grid-cols-2 gap-2">
            <Input type="password" autoComplete="new-password" placeholder={t("profiles.password.new")} value={pw} onChange={(e) => setPw(e.target.value)} />
            <Input type="password" autoComplete="new-password" placeholder={t("profiles.password.repeat")} value={pw2} onChange={(e) => setPw2(e.target.value)} />
          </div>
        )}
        {error && <p className="text-sm text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

function ImportDialog({ initialPath }: { initialPath?: string }) {
  const { t } = useTranslation();
  const library = useProfiles((s) => s.library);
  const [path, setPath] = useState(initialPath ?? "");
  const [password, setPassword] = useState("");
  const [needPw, setNeedPw] = useState(false);
  const [info, setInfo] = useState<ArchiveInfo | null>(null);
  const [only, setOnly] = useState<string[]>([]);
  const [groupId, setGroupId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inspect = async (p: string, pw?: string) => {
    setBusy(true);
    setError(null);
    try {
      const i = await profilesApi.inspectFile(p, pw ?? null);
      setInfo(i);
      setOnly(i.profiles.map((x) => x.id));
      setNeedPw(false);
    } catch (e) {
      const c = errorCode(e);
      if (c === "password_required") setNeedPw(true);
      else if (c === "wrong_password") setError(t("profiles.password.wrong"));
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (initialPath) void inspect(initialPath);
  }, [initialPath]);

  const pick = async () => {
    const p = await openFile({ multiple: false, filters: [{ name: "Camou Manager", extensions: ["camou", "zip"] }] });
    if (typeof p === "string") {
      setPath(p);
      setInfo(null);
      setPassword("");
      void inspect(p);
    }
  };

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await profilesApi.importFile({ path, password: password || null, only, groupId: groupId || null });
      toast("success", t("profiles.import.done", { count: r.ids.length }));
      if (r.failed.length) toast("error", t("profiles.import.failed", { count: r.failed.length, names: r.failed.join(", ") }));
      if (r.unopened.length) toast("error", t("profiles.import.unopened", { list: unopenedText(r.unopened) }));
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={close}
      dismissable={!busy}
      title={t("profiles.import.title")}
      width="max-w-lg"
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={run} disabled={busy || !info || only.length === 0}>
            <Upload size={14} /> {t("profiles.import.run", { count: only.length })}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex gap-2">
          <Input className="flex-1" readOnly value={path} placeholder={t("profiles.import.pick")} />
          <Button onClick={pick} disabled={busy}>
            {t("profiles.import.browse")}
          </Button>
        </div>
        {needPw && (
          <div className="flex gap-2">
            <Input autoFocus type="password" className="flex-1" placeholder={t("profiles.import.passwordPrompt")} value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void inspect(path, password)} />
            <Button onClick={() => inspect(path, password)} disabled={!password || busy}>
              {t("common.ok")}
            </Button>
          </div>
        )}
        {info && (
          <>
            <div className="text-xs text-muted">
              {t("profiles.import.summary", {
                kind: info.kind === "backup" ? t("profiles.import.kindBackup") : t("profiles.import.kindProfiles"),
                date: formatDateTime(info.createdAt),
                version: info.appVersion || "?",
              })}
              {!info.includesData && <> · {t("profiles.import.noData")}</>}
            </div>
            <div className="max-h-56 overflow-y-auto rounded-lg border border-line">
              <div className="flex items-center gap-2 border-b border-line px-3 py-1.5">
                <Checkbox
                  checked={only.length === info.profiles.length}
                  indeterminate={only.length > 0}
                  onChange={(v) => setOnly(v ? info.profiles.map((x) => x.id) : [])}
                  label={<span className="text-xs text-muted">{t("profiles.import.all", { count: info.profiles.length })}</span>}
                />
              </div>
              {info.profiles.map((x) => (
                <div key={x.id} className="flex items-center gap-2 px-3 py-1.5 text-sm">
                  <Checkbox checked={only.includes(x.id)} onChange={(v) => setOnly(v ? [...only, x.id] : only.filter((o) => o !== x.id))} />
                  <span className="flex-1 truncate">{x.name}</span>
                  {x.locked && <Lock size={12} className="text-muted" />}
                  <Badge>{x.engine}</Badge>
                </div>
              ))}
            </div>
            <label className="text-sm">
              {t("profiles.import.intoGroup")}
              <Select
                className="mt-1 w-full"
                value={groupId}
                onChange={setGroupId}
                options={[{ value: "", label: t("profiles.import.keepGroups") }, ...library.groups.map((g) => ({ value: g.id, label: g.name }))]}
              />
            </label>
          </>
        )}
        {error && <p className="text-sm text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------ engine switch */

function SwitchEngineDialog({ ids }: { ids: string[] }) {
  const { t } = useTranslation();
  const installed = useBrowsers((s) => s.installed);
  const [engine, setEngine] = useState<EngineId>("camoucat");
  const [version, setVersion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await profilesApi.switchEngine(ids, engine, version || null);
      toast("success", t("profiles.switch.done", { count: r.updated.length }));
      if (r.skipped.length) toast("info", t("profiles.toast.skippedLocked", { count: r.skipped.length }));
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={close}
      dismissable={!busy}
      title={t("profiles.switch.title", { count: ids.length })}
      width="max-w-md"
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={run} disabled={busy}>
            {busy ? t("profiles.form.working") : t("profiles.switch.run")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Segmented
          value={engine}
          onChange={(e) => {
            setEngine(e);
            setVersion("");
          }}
          options={[
            { value: "camouwolf", label: "Camouwolf · Chromium" },
            { value: "camoucat", label: "Camoucat · Firefox" },
          ]}
        />
        <Select
          className="w-full"
          value={version}
          onChange={setVersion}
          options={[{ value: "", label: t("profiles.form.versionDefaultShort") }, ...installed.filter((b) => b.engine === engine && b.healthy).map((b) => ({ value: b.id, label: b.id }))]}
        />
        <p className="text-xs text-muted">{t("profiles.switch.explain")}</p>
        {error && <p className="text-sm text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------ delete */

function ConfirmDeleteDialog({ ids }: { ids: string[] }) {
  const { t } = useTranslation();
  const profiles = useProfiles((s) => s.profiles);
  const [typed, setTyped] = useState("");
  const names = ids.map((id) => profiles[id]?.name).filter(Boolean);
  const needType = ids.length > 1;
  return (
    <Dialog
      open
      onClose={close}
      title={t("profiles.delete.title", { count: ids.length })}
      width="max-w-md"
      footer={
        <>
          <Button onClick={close}>{t("common.cancel")}</Button>
          <Button
            variant="danger"
            disabled={needType && typed !== String(ids.length)}
            onClick={() => {
              close();
              void deleteProfiles(ids);
            }}
          >
            <Trash2 size={14} /> {t("profiles.delete.run")}
          </Button>
        </>
      }
    >
      <p className="text-sm">{t("profiles.delete.body")}</p>
      <ul className="mt-2 max-h-40 overflow-y-auto text-sm text-muted">
        {names.slice(0, 50).map((n, i) => (
          <li key={i}>• {n}</li>
        ))}
        {names.length > 50 && <li>… +{names.length - 50}</li>}
      </ul>
      {needType && (
        <label className="mt-3 block text-sm">
          {t("profiles.delete.typeCount", { count: ids.length })}
          <Input className="mt-1 w-28" value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus />
        </label>
      )}
    </Dialog>
  );
}

function DeleteGroupDialog({ id }: { id: string }) {
  const { t } = useTranslation();
  const library = useProfiles((s) => s.library);
  const count = useProfiles((s) => Object.values(s.profiles).filter((p) => p.groupId === id && !p.deletedAt).length);
  const group = library.groups.find((g) => g.id === id);
  const [mode, setMode] = useState<"move" | "trash">("move");
  const [target, setTarget] = useState("");
  if (!group) return null;
  const run = async () => {
    try {
      await profilesApi.deleteGroup(id, mode === "move" ? target || null : null, mode === "trash");
      const scope = useProfiles.getState().scope;
      if (scope.kind === "group" && scope.id === id) useProfiles.getState().setScope({ kind: "all" });
      toast("success", t("profiles.groups.deleted", { name: group.name }));
      close();
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  return (
    <Dialog
      open
      onClose={close}
      title={t("profiles.groups.deleteTitle", { name: group.name })}
      width="max-w-md"
      footer={
        <>
          <Button onClick={close}>{t("common.cancel")}</Button>
          <Button variant="danger" onClick={run}>
            {t("profiles.groups.delete")}
          </Button>
        </>
      }
    >
      {count === 0 ? (
        <p className="text-sm">{t("profiles.groups.deleteEmpty")}</p>
      ) : (
        <div className="flex flex-col gap-3 text-sm">
          <p>{t("profiles.groups.deleteHas", { count })}</p>
          <Segmented
            value={mode}
            onChange={setMode}
            options={[
              { value: "move", label: t("profiles.groups.moveProfiles") },
              { value: "trash", label: t("profiles.groups.trashProfiles") },
            ]}
          />
          {mode === "move" && (
            <Select
              className="w-full"
              value={target}
              onChange={setTarget}
              options={[{ value: "", label: t("profiles.scope.ungrouped") }, ...library.groups.filter((g) => g.id !== id).map((g) => ({ value: g.id, label: g.name }))]}
            />
          )}
        </div>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------ library */

function ListEditor<T extends { key: string; name: string; color: string }>({
  items,
  onSave,
  onDelete,
  onMove,
  addLabel,
  extra,
}: {
  items: T[];
  onSave: (item: T | null, name: string, color: string) => Promise<void>;
  onDelete: (item: T) => Promise<void>;
  onMove?: (from: number, to: number) => Promise<void>;
  addLabel: string;
  extra?: (item: T) => React.ReactNode;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [color, setColor] = useState(SWATCHES[0]);
  const start = (item: T | null) => {
    setEditing(item?.key ?? "__new");
    setName(item?.name ?? "");
    setColor(item?.color ?? SWATCHES[items.length % SWATCHES.length]);
  };
  const save = async (item: T | null) => {
    if (!name.trim()) return;
    try {
      await onSave(item, name.trim(), color);
      setEditing(null);
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  const editor = (item: T | null) => (
    <div className="flex flex-col gap-2 rounded-lg border border-accent/50 p-2">
      <Input autoFocus className="w-full" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void save(item)} />
      <ColorPicker value={color} onChange={setColor} />
      <div className="flex justify-end gap-2">
        <Button size="sm" onClick={() => setEditing(null)}>
          {t("common.cancel")}
        </Button>
        <Button size="sm" variant="primary" onClick={() => save(item)} disabled={!name.trim()}>
          {t("common.save")}
        </Button>
      </div>
    </div>
  );
  return (
    <div className="flex flex-col gap-1.5">
      {items.map((item, i) =>
        editing === item.key ? (
          <div key={item.key}>{editor(item)}</div>
        ) : (
          <div key={item.key} className="group flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-panel-2">
            <span className="h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
            <span className="flex-1 truncate text-sm">{item.name}</span>
            {extra?.(item)}
            {onMove && (
              <>
                <button type="button" className="text-muted opacity-0 group-hover:opacity-100 disabled:invisible" disabled={i === 0} onClick={() => onMove(i, i - 1)}>
                  <ArrowUp size={13} />
                </button>
                <button type="button" className="text-muted opacity-0 group-hover:opacity-100 disabled:invisible" disabled={i === items.length - 1} onClick={() => onMove(i, i + 1)}>
                  <ArrowDown size={13} />
                </button>
              </>
            )}
            <button type="button" className="text-muted opacity-0 group-hover:opacity-100" onClick={() => start(item)} title={t("common.edit")}>
              <Pencil size={13} />
            </button>
            <button
              type="button"
              className="text-muted opacity-0 hover:text-danger group-hover:opacity-100"
              onClick={() => onDelete(item).catch((e) => toast("error", errorText(e)))}
              title={t("common.delete")}
            >
              <Trash2 size={13} />
            </button>
          </div>
        ),
      )}
      {editing === "__new" ? (
        editor(null)
      ) : (
        <Button size="sm" variant="ghost" className="self-start" onClick={() => start(null)}>
          <Plus size={13} /> {addLabel}
        </Button>
      )}
    </div>
  );
}

function LibraryDialog({ tab: initialTab }: { tab: "groups" | "statuses" | "tags" | "templates" }) {
  const { t } = useTranslation();
  const library = useProfiles((s) => s.library);
  const profiles = useProfiles((s) => s.profiles);
  const [tab, setTab] = useState(initialTab);
  const [editTemplate, setEditTemplate] = useState<Template | "new" | null>(null);
  const counts = useMemo(() => {
    const groups: Record<string, number> = {};
    const statuses: Record<string, number> = {};
    const tags: Record<string, number> = {};
    for (const p of Object.values(profiles)) {
      if (p.deletedAt) continue;
      if (p.groupId) groups[p.groupId] = (groups[p.groupId] ?? 0) + 1;
      if (p.statusId) statuses[p.statusId] = (statuses[p.statusId] ?? 0) + 1;
      for (const tag of p.tags) tags[tag.toLowerCase()] = (tags[tag.toLowerCase()] ?? 0) + 1;
    }
    return { groups, statuses, tags };
  }, [profiles]);
  const count = (n?: number) => <span className="text-xs text-muted">{n ?? 0}</span>;

  if (editTemplate) {
    return <ProfileForm mode="template" template={editTemplate === "new" ? null : editTemplate} onClose={() => setEditTemplate(null)} />;
  }

  return (
    <Dialog open onClose={close} title={t("profiles.library.title")} width="max-w-lg">
      <div className="mb-3">
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: "groups", label: t("profiles.library.groups") },
            { value: "statuses", label: t("profiles.library.statuses") },
            { value: "tags", label: t("profiles.library.tags") },
            { value: "templates", label: t("profiles.library.templates") },
          ]}
        />
      </div>
      {tab === "groups" && (
        <ListEditor
          items={library.groups.map((g) => ({ key: g.id, name: g.name, color: g.color }))}
          addLabel={t("profiles.groups.add")}
          extra={(g) => count(counts.groups[g.key])}
          onSave={async (item, name, color) => void (await profilesApi.saveGroup({ id: item?.key ?? null, name, color }))}
          onDelete={async (item) => useProfiles.getState().openDialog({ kind: "deleteGroup", id: item.key })}
          onMove={async (from, to) => {
            const ids = library.groups.map((g) => g.id);
            const [x] = ids.splice(from, 1);
            ids.splice(to, 0, x);
            await profilesApi.reorderGroups(ids);
          }}
        />
      )}
      {tab === "statuses" && (
        <ListEditor
          items={library.statuses.map((s) => ({ key: s.id, name: s.name, color: s.color }))}
          addLabel={t("profiles.library.addStatus")}
          extra={(s) => count(counts.statuses[s.key])}
          onSave={async (item, name, color) => void (await profilesApi.saveStatus({ id: item?.key ?? null, name, color }))}
          onDelete={async (item) => {
            if (await askConfirm(t("profiles.library.deleteStatus", { name: item.name }), t("profiles.library.deleteStatusBody"), { danger: true, confirmLabel: t("common.delete") }))
              await profilesApi.deleteStatus(item.key);
          }}
          onMove={async (from, to) => {
            const ids = library.statuses.map((s) => s.id);
            const [x] = ids.splice(from, 1);
            ids.splice(to, 0, x);
            await profilesApi.reorderStatuses(ids);
          }}
        />
      )}
      {tab === "tags" && (
        <ListEditor
          items={library.tags.map((tg) => ({ key: tg.name, name: tg.name, color: tg.color }))}
          addLabel={t("profiles.library.addTag")}
          extra={(tg) => count(counts.tags[tg.key.toLowerCase()])}
          onSave={async (item, name, color) => void (await profilesApi.saveTag(name, color, item?.key ?? null))}
          onDelete={async (item) => {
            if (await askConfirm(t("profiles.library.deleteTag", { name: item.name }), t("profiles.library.deleteTagBody"), { danger: true, confirmLabel: t("common.delete") }))
              await profilesApi.deleteTag(item.key);
          }}
        />
      )}
      {tab === "templates" && (
        <div className="flex flex-col gap-1.5">
          {library.templates.length === 0 && <p className="text-sm text-muted">{t("profiles.library.noTemplates")}</p>}
          {library.templates.map((tpl) => (
            <div key={tpl.id} className="group flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-panel-2">
              <span className="flex-1 truncate text-sm">{tpl.name}</span>
              <Badge>{tpl.settings.engine}</Badge>
              {tpl.count > 1 && <Badge>×{tpl.count}</Badge>}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  useProfiles.getState().openDialog({ kind: "create", template: tpl });
                }}
              >
                {t("profiles.library.useTemplate")}
              </Button>
              <button type="button" className="text-muted opacity-0 group-hover:opacity-100" onClick={() => setEditTemplate(tpl)}>
                <Pencil size={13} />
              </button>
              <button
                type="button"
                className="text-muted opacity-0 hover:text-danger group-hover:opacity-100"
                onClick={async () => {
                  if (await askConfirm(t("profiles.library.deleteTemplate", { name: tpl.name }), undefined, { danger: true, confirmLabel: t("common.delete") }))
                    await profilesApi.deleteTemplate(tpl.id).catch((e) => toast("error", errorText(e)));
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
          <Button size="sm" variant="ghost" className="self-start" onClick={() => setEditTemplate("new")}>
            <Plus size={13} /> {t("profiles.library.addTemplate")}
          </Button>
        </div>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------ bookmarks */

function parseBookmarksHtml(html: string): Bookmark[] {
  // Netscape bookmark file, as every browser exports.
  const doc = new DOMParser().parseFromString(html, "text/html");
  const out: Bookmark[] = [];
  const walk = (dl: Element, folder: string) => {
    for (const dt of Array.from(dl.children)) {
      if (dt.tagName !== "DT") continue;
      const a = dt.querySelector(":scope > a");
      const h3 = dt.querySelector(":scope > h3");
      if (a) {
        const url = a.getAttribute("href") ?? "";
        if (/^(https?|ftp|file):/i.test(url)) out.push({ id: crypto.randomUUID(), title: a.textContent?.trim() || url, url, folder });
      } else if (h3) {
        const sub = dt.querySelector(":scope > dl");
        const name = h3.textContent?.trim() ?? "";
        if (sub) walk(sub, folder ? `${folder}/${name}` : name);
      }
    }
  };
  const root = doc.querySelector("dl");
  if (root) walk(root, "");
  return out;
}

function BookmarksDialog({ groupId }: { groupId: string }) {
  const { t } = useTranslation();
  const group = useProfiles((s) => s.library.groups.find((g) => g.id === groupId));
  const [items, setItems] = useState<Bookmark[]>(group?.bookmarks ?? []);
  const [busy, setBusy] = useState(false);
  if (!group) return null;
  const set = (i: number, patch: Partial<Bookmark>) => setItems(items.map((b, j) => (i === j ? { ...b, ...patch } : b)));
  const save = async () => {
    setBusy(true);
    try {
      await profilesApi.setBookmarks(groupId, items.filter((b) => b.url.trim()));
      toast("success", t("profiles.bookmarks.saved"));
      close();
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const importHtml = () => {
    // A file input reads the file in the page; no path goes to the backend.
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".html,.htm,text/html";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const parsed = parseBookmarksHtml(await file.text());
        setItems((cur) => [...cur, ...parsed]);
        toast("success", t("profiles.bookmarks.imported", { count: parsed.length }));
      } catch (e) {
        toast("error", errorText(e));
      }
    };
    input.click();
  };
  return (
    <Dialog
      open
      onClose={close}
      dismissable={!busy}
      title={t("profiles.bookmarks.title", { name: group.name })}
      width="max-w-2xl"
      footer={
        <>
          <Button variant="ghost" className="mr-auto" onClick={importHtml}>
            {t("profiles.bookmarks.importHtml")}
          </Button>
          <Button onClick={close} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={save} disabled={busy}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-xs text-muted">{t("profiles.bookmarks.explain")}</p>
      <div className="flex flex-col gap-1.5">
        <div className="grid grid-cols-[1fr_1.4fr_0.8fr_auto] gap-2 px-1 text-[11px] font-medium text-muted uppercase">
          <span>{t("profiles.bookmarks.name")}</span>
          <span>URL</span>
          <span>{t("profiles.bookmarks.folder")}</span>
          <span />
        </div>
        {items.map((b, i) => (
          <div key={b.id} className="grid grid-cols-[1fr_1.4fr_0.8fr_auto] items-center gap-2">
            <Input value={b.title} onChange={(e) => set(i, { title: e.target.value })} />
            <Input value={b.url} placeholder="https://" onChange={(e) => set(i, { url: e.target.value })} />
            <Input value={b.folder} placeholder="/" onChange={(e) => set(i, { folder: e.target.value })} />
            <button type="button" className="text-muted hover:text-danger" onClick={() => setItems(items.filter((_, j) => j !== i))}>
              <Trash2 size={14} />
            </button>
          </div>
        ))}
        <Button size="sm" variant="ghost" className="self-start" onClick={() => setItems([...items, { id: crypto.randomUUID(), title: "", url: "", folder: "" }])}>
          <Plus size={13} /> {t("profiles.bookmarks.add")}
        </Button>
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------ host */

export function ProfileDialogs() {
  const dialog = useProfiles((s) => s.dialog);
  const profiles = useProfiles((s) => s.profiles);
  if (!dialog) return null;
  switch (dialog.kind) {
    case "create":
      return <ProfileForm mode="create" template={dialog.template} duplicateOf={dialog.duplicateOf} onClose={close} />;
    case "edit": {
      const p = profiles[dialog.id];
      return p ? <ProfileForm key={p.id} mode="edit" profile={p} initialTab={dialog.tab} onClose={close} /> : null;
    }
    case "bulkEdit":
      return <BulkEditDialog ids={dialog.ids} />;
    case "clone":
      return <CloneDialog id={dialog.id} />;
    case "unlock":
      return <UnlockDialog id={dialog.id} then={dialog.then} />;
    case "password":
      return <PasswordDialog id={dialog.id} />;
    case "export":
      return <ExportDialog ids={dialog.ids} />;
    case "import":
      return <ImportDialog initialPath={dialog.path} />;
    case "importOther":
      return <ImportOtherDialog />;
    case "assignProxies":
      return <AssignProxiesDialog profileIds={dialog.ids} onClose={close} />;
    case "assignExtensions":
      return <AssignExtensionsDialog profileIds={dialog.ids} onClose={close} />;
    case "groupExtensions":
      return <GroupExtensionsDialog groupId={dialog.groupId} onClose={close} />;
    case "connectCode":
      return <ConnectCodeDialog id={dialog.id} onClose={close} />;
    case "library":
      return <LibraryDialog tab={dialog.tab} />;
    case "bookmarks":
      return <BookmarksDialog groupId={dialog.groupId} />;
    case "switchEngine":
      return <SwitchEngineDialog ids={dialog.ids} />;
    case "confirmDelete":
      return <ConfirmDeleteDialog ids={dialog.ids} />;
    case "deleteGroup":
      return <DeleteGroupDialog id={dialog.id} />;
  }
}

/** Ask for a new group name and create it; the id. */
export async function newGroup(name?: string): Promise<string | null> {
  const n = name ?? (await askText(i18n.t("profiles.groups.newPrompt")));
  if (!n?.trim()) return null;
  try {
    const g = await profilesApi.saveGroup({ name: n.trim() });
    return g.id;
  } catch (e) {
    toast("error", errorText(e));
    return null;
  }
}
