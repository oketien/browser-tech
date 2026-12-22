/**
 * Settings for profiles: the trash, and backing everything up or restoring
 * a backup.
 */
import { open as openFile, save as saveFile } from "@tauri-apps/plugin-dialog";
import { DatabaseBackup, History } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Checkbox, Dialog, Field, Input, Select } from "@/components/ui";
import { formatBytes } from "@/lib/browsers";
import i18n from "@/lib/i18n";
import type { Settings } from "@/lib/ipc";
import { APP_DATA_KEYS, type ArchiveInfo, errorCode, errorText, formatDateTime, profilesApi, unopenedText } from "@/lib/profiles";
import { useApp } from "@/lib/store";

function BackupDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [includeData, setIncludeData] = useState(true);
  const [includeSettings, setIncludeSettings] = useState(true);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (pw !== pw2) return setError(t("profiles.form.errors.passwordMatch"));
    const stamp = new Date().toISOString().slice(0, 10);
    const path = await saveFile({ defaultPath: `camou-backup-${stamp}.camou`, filters: [{ name: "Camou Manager", extensions: ["camou"] }] });
    if (!path) return;
    setBusy(true);
    setError(null);
    try {
      const r = await profilesApi.backup({ path, password: pw || null, includeData, includeSettings });
      toast("success", t("profiles.backup.done", { count: r.profiles, size: formatBytes(r.bytes) }));
      if (r.sealed) toast("error", t("profiles.export.sealed", { count: r.sealed }));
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
      title={t("profiles.backup.create")}
      width="max-w-md"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={run} disabled={busy}>
            {busy ? t("profiles.form.working") : t("profiles.backup.run")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted">{t("profiles.backup.explain")}</p>
        <Checkbox checked={includeData} onChange={setIncludeData} label={t("profiles.export.includeData")} />
        <Checkbox checked={includeSettings} onChange={setIncludeSettings} label={t("profiles.backup.includeSettings")} />
        <div className="grid grid-cols-2 gap-2">
          <Input type="password" autoComplete="new-password" placeholder={t("profiles.backup.passwordOptional")} value={pw} onChange={(e) => setPw(e.target.value)} />
          <Input type="password" autoComplete="new-password" placeholder={t("profiles.password.repeat")} value={pw2} onChange={(e) => setPw2(e.target.value)} />
        </div>
        {!pw && <p className="-mt-1 text-xs text-warning">{t("profiles.export.plainSecrets")}</p>}
        {error && <p className="text-sm text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

/** "proxy library (3), extensions (1), …" for the libraries in `counts` that have items; "" when none has. */
function appDataList(counts: Record<string, number> | undefined): string {
  const have = counts ?? {};
  return APP_DATA_KEYS.filter((k) => (have[k] ?? 0) > 0)
    .map((k) => `${i18n.t(`profiles.backup.data.${k}`)} (${have[k]})`)
    .join(", ");
}

function RestoreDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [path, setPath] = useState("");
  const [pw, setPw] = useState("");
  const [needPw, setNeedPw] = useState(false);
  const [info, setInfo] = useState<ArchiveInfo | null>(null);
  const [replace, setReplace] = useState(false);
  const [restoreSettings, setRestoreSettings] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inspect = async (p: string, password?: string) => {
    setBusy(true);
    setError(null);
    try {
      setInfo(await profilesApi.inspectFile(p, password ?? null));
      setNeedPw(false);
    } catch (e) {
      const c = errorCode(e);
      if (c === "password_required") setNeedPw(true);
      else setError(c === "wrong_password" ? t("profiles.password.wrong") : errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const pick = async () => {
    const p = await openFile({ multiple: false, filters: [{ name: "Camou Manager", extensions: ["camou", "zip"] }] });
    if (typeof p !== "string") return;
    setPath(p);
    setInfo(null);
    setPw("");
    void inspect(p);
  };
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await profilesApi.restoreBackup({ path, password: pw || null, replace, restoreSettings });
      toast("success", t("profiles.backup.restored", { count: r.ids.length }));
      if (r.failed.length) toast("error", t("profiles.import.failed", { count: r.failed.length, names: r.failed.join(", ") }));
      if (r.skipped.length) toast("info", t("profiles.backup.skipped", { count: r.skipped.length }));
      const brought = appDataList(r.appData);
      if (brought) toast("success", t("profiles.backup.restoredData", { list: brought }));
      if (r.appDataFailed.length)
        toast("error", t("profiles.backup.dataFailed", { list: r.appDataFailed.map((k) => t(`profiles.backup.data.${k}`, { defaultValue: k })).join(", ") }));
      if (r.unopened.length) toast("error", t("profiles.import.unopened", { list: unopenedText(r.unopened) }));
      if (r.movedAside) toast("info", t("profiles.backup.movedAside", { path: r.movedAside }));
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
      title={t("profiles.backup.restore")}
      width="max-w-md"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant={replace ? "danger" : "primary"} onClick={run} disabled={busy || !info}>
            {busy ? t("profiles.form.working") : t("profiles.backup.restoreRun")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex gap-2">
          <Input readOnly className="flex-1" value={path} placeholder={t("profiles.import.pick")} />
          <Button onClick={pick} disabled={busy}>
            {t("profiles.import.browse")}
          </Button>
        </div>
        {needPw && (
          <div className="flex gap-2">
            <Input autoFocus type="password" className="flex-1" placeholder={t("profiles.import.passwordPrompt")} value={pw} onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void inspect(path, pw)} />
            <Button onClick={() => inspect(path, pw)} disabled={!pw || busy}>
              {t("common.ok")}
            </Button>
          </div>
        )}
        {info && (
          <>
            <p className="text-sm">
              {t("profiles.import.summary", {
                kind: info.kind === "backup" ? t("profiles.import.kindBackup") : t("profiles.import.kindProfiles"),
                date: formatDateTime(info.createdAt),
                version: info.appVersion || "?",
              })}{" "}
              · {t("profiles.backup.count", { count: info.profiles.length })}
            </p>
            {appDataList(info.appData) && <p className="text-xs text-muted">{t("profiles.backup.holds", { list: appDataList(info.appData) })}</p>}
            <Select<string>
              value={replace ? "replace" : "merge"}
              onChange={(v) => setReplace(v === "replace")}
              options={[
                { value: "merge", label: t("profiles.backup.merge") },
                { value: "replace", label: t("profiles.backup.replace") },
              ]}
            />
            <p className="text-xs text-muted">{replace ? t("profiles.backup.replaceHint") : t("profiles.backup.mergeHint")}</p>
            {info.includesSettings && <Checkbox checked={restoreSettings} onChange={setRestoreSettings} label={t("profiles.backup.restoreSettings")} />}
          </>
        )}
        {error && <p className="text-sm text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

export function ProfileSettingsFields({ settings, set }: { settings: Settings; set: (patch: Partial<Settings>) => Promise<void> }) {
  const { t } = useTranslation();
  const [dialog, setDialog] = useState<"backup" | "restore" | null>(null);
  return (
    <>
      <Field label={t("settings.trashRetention")} hint={t("settings.trashRetentionHint")}>
        <Select<string>
          value={String(settings.trashRetentionDays)}
          onChange={(v) => void set({ trashRetentionDays: Number(v) })}
          options={[7, 14, 30, 60, 90, 0].map((d) => ({ value: String(d), label: d === 0 ? t("settings.trashNever") : t("settings.trashDays", { count: d }) }))}
        />
      </Field>
      <Field label={t("settings.launchParallel")} hint={t("settings.launchParallelHint")}>
        <Select<string>
          value={String(settings.launchParallel ?? 3)}
          onChange={(v) => void set({ launchParallel: Number(v) })}
          options={[1, 2, 3, 5, 8, 10].map((n) => ({ value: String(n), label: String(n) }))}
        />
      </Field>
      <Field label={t("profiles.backup.create")} hint={t("profiles.backup.hint")}>
        <Button onClick={() => setDialog("backup")}>
          <DatabaseBackup size={15} /> {t("profiles.backup.run")}
        </Button>
      </Field>
      <Field label={t("profiles.backup.restore")} hint={t("profiles.backup.restoreHint")}>
        <Button onClick={() => setDialog("restore")}>
          <History size={15} /> {t("profiles.backup.restoreRun")}
        </Button>
      </Field>
      {dialog === "backup" && <BackupDialog onClose={() => setDialog(null)} />}
      {dialog === "restore" && <RestoreDialog onClose={() => setDialog(null)} />}
    </>
  );
}
