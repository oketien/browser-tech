import { relaunch } from "@tauri-apps/plugin-process";
import { Check, Download, FileArchive, FolderOpen, Keyboard, RefreshCw, ScrollText, Sparkles } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Card, cx, Dialog, Field, Input, PageHeader, Segmented, Select, Switch } from "@/components/ui";
import { ProfileSettingsFields } from "@/components/profiles/BackupSettings";
import { checkForUpdates, updateNotConfiguredText } from "@/lib/actions";
import { api, type DefaultBrowserStatus, engineApi, type Diagnostics, errorMessage, events, on, type Settings, type Theme, type UpdateProgress } from "@/lib/ipc";
import { SyncSettings } from "@/components/sync/SyncSettings";
import { SecuritySettings } from "@/components/security/SecuritySettings";
import { useBrowsers } from "@/lib/browsers";
import { guardState, useProfiles } from "@/lib/profiles";
import { LANGUAGES } from "@/lib/languages";
import { useApp } from "@/lib/store";
import { platform } from "@/lib/platform";

const ACCENTS = ["#6d5efc", "#3b82f6", "#06b6d4", "#10b981", "#f59e0b", "#ef4444", "#ec4899", "#8b5cf6"];

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={`settings-${id}`} className="scroll-mt-4">
      <h2 className="mb-2 px-1 text-xs font-semibold uppercase tracking-wide text-muted">{title}</h2>
      <Card>{children}</Card>
    </section>
  );
}

/** A text setting saved when the field loses focus or Enter is pressed. */
function TextSetting({
  value,
  onSave,
  placeholder,
  className,
  type = "text",
}: { value: string; onSave: (v: string) => void; placeholder?: string; className?: string; type?: "text" | "password" }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => draft !== value && onSave(draft.trim());
  return (
    <Input
      type={type}
      value={draft}
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      className={className}
    />
  );
}

/** Says so when the Node.js path in Settings is not the one the engine runs on. */
function NodePathWarning() {
  const { t } = useTranslation();
  const status = useBrowsers((s) => s.status);
  useEffect(() => {
    if (!useBrowsers.getState().status) void engineApi.status().then((st) => useBrowsers.setState({ status: st })).catch(() => {});
  }, []);
  const problem = status?.nodePathProblem;
  if (!problem) return null;
  return (
    <span className="mt-1 block text-warning">
      {t(`settings.nodePathProblem.${problem.reason}`, { path: problem.path, version: problem.version ?? "" })}{" "}
      {status?.running && status.nodePath ? t("settings.nodePathUsing", { path: status.nodePath }) : ""}
    </span>
  );
}

/** The profile links from other apps open in when the app does not ask. */
function LinkProfileSelect({ value, onChange }: { value: string | null; onChange: (id: string | null) => void }) {
  const { t } = useTranslation();
  const all = useProfiles((s) => s.profiles);
  const profiles = Object.values(all)
    .filter((p) => !p.deletedAt)
    .sort((a, b) => a.name.localeCompare(b.name));
  const current = value && profiles.some((p) => p.id === value) ? value : "";
  return (
    <Select
      value={current}
      onChange={(id) => onChange(id || null)}
      options={[{ value: "", label: t("settings.linkProfileNone") }, ...profiles.map((p) => ({ value: p.id, label: p.name }))]}
      label={t("settings.linkProfile")}
      className="w-72"
    />
  );
}

/** The launch guard's hint, with how many profiles it would stop now. */
function RequireProxyHint({ on }: { on: boolean }) {
  const { t } = useTranslation();
  const profiles = useProfiles((s) => s.profiles);
  const groups = useProfiles((s) => s.library.groups);
  const blocked = Object.values(profiles).filter((p) => !p.deletedAt && guardState(p, groups) === "blocked").length;
  return (
    <>
      {t("settings.requireProxyHint")}
      {blocked > 0 && <span className={cx("mt-1 block", on && "text-warning")}>{t(on ? "settings.requireProxyBlocked" : "settings.requireProxyWouldBlock", { count: blocked })}</span>}
    </>
  );
}

function formatMb(mb: number | null | undefined): string {
  if (mb == null) return "—";
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
}

function DiagnosticsTable({ d }: { d: Diagnostics }) {
  const rows: [string, string][] = [
    ["App", `${d.appVersion} (Tauri ${d.tauriVersion})`],
    ["WebView", d.webviewVersion ?? "—"],
    ["OS", [d.osVersion ?? d.osName, d.arch].filter(Boolean).join(" · ")],
    ["Kernel", d.kernelVersion ?? "—"],
    ["CPU", `${d.cpuBrand} · ${d.cpuCores}`],
    ["RAM", `${formatMb(d.availableMemoryMb)} / ${formatMb(d.totalMemoryMb)}`],
    ["Disk", `${formatMb(d.dataDiskFreeMb)} / ${formatMb(d.dataDiskTotalMb)}`],
    ["Process", formatMb(d.processMemoryMb)],
  ];
  return (
    <dl className="selectable grid grid-cols-[110px_1fr] gap-x-4 gap-y-1.5 px-5 py-4 text-xs">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="font-mono">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function SettingsPage() {
  const { t } = useTranslation();
  const settings = useApp((s) => s.settings);
  const info = useApp((s) => s.info);
  const update = useApp((s) => s.update);
  const section = useApp((s) => s.settingsSection);
  const updateSettings = useApp((s) => s.updateSettings);
  const setSettingsLocal = useApp((s) => s.setSettingsLocal);
  const toast = useApp((s) => s.toast);
  const sound = useApp((s) => s.sound);
  const navigate = useApp((s) => s.navigate);
  const setReportOpen = useApp((s) => s.setReportOpen);
  const setOnboardingOpen = useApp((s) => s.setOnboardingOpen);
  const setWhatsNewOpen = useApp((s) => s.setWhatsNewOpen);
  const [savedFlash, setSavedFlash] = useState(false);
  const [browser, setBrowser] = useState<DefaultBrowserStatus | null>(null);
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const [checking, setChecking] = useState(false);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [installed, setInstalled] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api.defaultBrowserStatus().then(setBrowser).catch(() => {});
    void api.diagnostics().then(setDiag).catch(() => {});
    const un = on<UpdateProgress>(events.updateProgress, setProgress);
    return () => void un.then((f) => f());
  }, []);

  useEffect(() => {
    if (!section) return;
    document.getElementById(`settings-${section}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [section]);

  const set = useCallback(
    async (patch: Partial<Settings>) => {
      await updateSettings(patch);
      setSavedFlash(true);
      window.setTimeout(() => setSavedFlash(false), 1200);
    },
    [updateSettings],
  );

  if (!settings || !info) return null;

  // The engine reads these when it starts. It restarts for them once no
  // profile is open, since its restart would close every open browser.
  const setForEngine = async (patch: Partial<Settings>) => {
    await set(patch);
    if (Object.values(useProfiles.getState().profiles).some((p) => p.run)) toast("info", t("settings.engineRestartLater"));
  };

  const toggleDefault = async (enable: boolean) => {
    try {
      setBrowser(await api.setDefaultBrowser(enable));
    } catch (e) {
      toast("error", t("errors.generic", { message: errorMessage(e) }));
    }
  };

  const install = async () => {
    try {
      setProgress({ downloaded: 0, total: null, done: false });
      await api.installUpdate();
      setInstalled(true);
    } catch (e) {
      setProgress(null);
      toast("error", t("errors.generic", { message: errorMessage(e) }));
    }
  };

  const percent =
    progress?.total && progress.total > 0 ? `${Math.min(100, Math.round((progress.downloaded / progress.total) * 100))}%` : "";

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={t("settings.title")}
        actions={
          <span className={cx("flex items-center gap-1 text-xs text-success transition-opacity", savedFlash ? "opacity-100" : "opacity-0")}>
            <Check size={14} />
            {t("settings.saved")}
          </span>
        }
      />
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-7 px-6 py-6">
          <Section id="general" title={t("settings.sections.general")}>
            <Field label={t("settings.language")} hint={t("settings.languageHint")}>
              <Select
                value={settings.language}
                onChange={(language) => void set({ language })}
                options={LANGUAGES.map((l) => ({ value: l.code, label: l.name }))}
                label={t("settings.language")}
              />
            </Field>
            <Field label={t("settings.sound")} hint={t("settings.soundHint")}>
              <Switch checked={settings.soundEnabled} onChange={(soundEnabled) => void set({ soundEnabled })} label={t("settings.sound")} />
            </Field>
            {settings.soundEnabled && (
              <Field label={t("settings.soundVolume")}>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={settings.soundVolume}
                  onChange={(e) => setSettingsLocal({ ...settings, soundVolume: Number(e.target.value) })}
                  onMouseUp={(e) => void set({ soundVolume: Number((e.target as HTMLInputElement).value) })}
                  onKeyUp={(e) => void set({ soundVolume: Number((e.target as HTMLInputElement).value) })}
                  className="w-36 accent-[var(--accent)]"
                  aria-label={t("settings.soundVolume")}
                />
                <Button size="sm" onClick={() => sound("success")}>
                  {t("settings.soundTest")}
                </Button>
              </Field>
            )}
            <Field label={t("settings.showTips")}>
              <Switch checked={settings.showTips} onChange={(showTips) => void set({ showTips })} label={t("settings.showTips")} />
            </Field>
            <Field label={t("settings.replayOnboarding")}>
              <Button size="sm" onClick={() => setOnboardingOpen(true)}>
                {t("common.open")}
              </Button>
              {settings.dismissedTips.length > 0 && (
                <Button size="sm" onClick={() => void set({ dismissedTips: [] })}>
                  {t("settings.resetTips")}
                </Button>
              )}
            </Field>
            <Field label={t("settings.shortcutsLink")}>
              <Button size="sm" onClick={() => navigate("shortcuts")}>
                <Keyboard size={14} />
                {t("nav.shortcuts")}
              </Button>
            </Field>
          </Section>

          <Section id="appearance" title={t("settings.sections.appearance")}>
            <Field label={t("settings.theme")}>
              <Segmented<Theme>
                value={settings.theme}
                onChange={(theme) => void set({ theme })}
                options={[
                  { value: "system", label: t("settings.themeSystem") },
                  { value: "light", label: t("settings.themeLight") },
                  { value: "dark", label: t("settings.themeDark") },
                ]}
              />
            </Field>
            <Field label={t("settings.accent")}>
              <div className="flex items-center gap-1.5">
                {ACCENTS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-label={c}
                    onClick={() => void set({ accentColor: c })}
                    className={cx("h-6 w-6 rounded-full ring-offset-2 ring-offset-[var(--panel)]", settings.accentColor === c && "ring-2 ring-[var(--text)]")}
                    style={{ background: c }}
                  />
                ))}
                <input
                  type="color"
                  value={settings.accentColor}
                  onChange={(e) => setSettingsLocal({ ...settings, accentColor: e.target.value })}
                  onBlur={(e) => void set({ accentColor: e.target.value })}
                  className="h-7 w-9 cursor-pointer rounded border border-line bg-transparent"
                  aria-label={t("settings.accent")}
                />
              </div>
            </Field>
            <Field label={t("settings.uiScale")}>
              <Select
                value={String(settings.uiScale)}
                onChange={(v) => void set({ uiScale: Number(v) })}
                options={["0.8", "0.9", "1", "1.1", "1.2", "1.3", "1.4"].map((v) => ({ value: v, label: `${Math.round(Number(v) * 100)}%` }))}
              />
            </Field>
          </Section>

          <Section id="startup" title={t("settings.sections.startup")}>
            <Field label={t("settings.showTray")}>
              <Switch checked={settings.showTrayIcon} onChange={(showTrayIcon) => void set({ showTrayIcon })} label={t("settings.showTray")} />
            </Field>
            <Field label={t("settings.closeToTray")} hint={t("settings.closeToTrayHint")}>
              <Switch
                checked={settings.closeToTray}
                disabled={!settings.showTrayIcon}
                onChange={(closeToTray) => void set({ closeToTray })}
                label={t("settings.closeToTray")}
              />
            </Field>
            <Field label={t("settings.launchAtLogin")}>
              <Switch checked={settings.launchAtLogin} onChange={(launchAtLogin) => void set({ launchAtLogin })} label={t("settings.launchAtLogin")} />
            </Field>
            <Field label={t("settings.startMinimized")}>
              <Switch
                checked={settings.startMinimized}
                disabled={!settings.launchAtLogin || !settings.showTrayIcon}
                onChange={(startMinimized) => void set({ startMinimized })}
                label={t("settings.startMinimized")}
              />
            </Field>
          </Section>

          <Section id="defaultBrowser" title={t("settings.sections.defaultBrowser")}>
            <Field
              label={browser?.isDefault ? t("settings.defaultBrowserIs") : t("settings.defaultBrowserNot")}
              hint={browser?.needsUserAction ? t("settings.defaultBrowserNeedsUser") : t("settings.defaultBrowserHint")}
            >
              <Button size="sm" onClick={() => void api.defaultBrowserStatus().then(setBrowser)} aria-label={t("common.refresh")}>
                <RefreshCw size={14} />
              </Button>
              {browser?.isDefault || browser?.registered ? (
                <Button size="sm" onClick={() => void toggleDefault(false)}>
                  {t("settings.unsetDefault")}
                </Button>
              ) : null}
              {!browser?.isDefault && (
                <Button size="sm" variant="primary" onClick={() => void toggleDefault(true)}>
                  {t("settings.setDefault")}
                </Button>
              )}
            </Field>
            <Field label={t("settings.askProfileForLinks")}>
              <Switch
                checked={settings.askProfileForLinks}
                onChange={(askProfileForLinks) => void set({ askProfileForLinks })}
                label={t("settings.askProfileForLinks")}
              />
            </Field>
            {!settings.askProfileForLinks && (
              <Field label={t("settings.linkProfile")} hint={t("settings.linkProfileHint")}>
                <LinkProfileSelect value={settings.defaultLinkProfile} onChange={(defaultLinkProfile) => void set({ defaultLinkProfile })} />
              </Field>
            )}
          </Section>

          <Section id="updates" title={t("settings.sections.updates")}>
            <Field
              label={`${t("settings.version")} ${info.version}`}
              hint={
                update
                  ? !update.configured
                    ? updateNotConfiguredText(update)
                    : update.available
                      ? t("settings.updateAvailable", { version: update.version })
                      : t("settings.upToDate", { version: update.currentVersion })
                  : undefined
              }
            >
              <Button size="sm" onClick={() => setWhatsNewOpen(true)}>
                <Sparkles size={14} />
                {t("settings.whatsNew")}
              </Button>
              <Button
                size="sm"
                disabled={checking}
                onClick={() => {
                  setChecking(true);
                  void checkForUpdates(true).finally(() => setChecking(false));
                }}
              >
                <RefreshCw size={14} className={checking ? "animate-spin" : ""} />
                {t("settings.checkNow")}
              </Button>
            </Field>
            {update?.available && (
              <Field
                label={t("settings.updateAvailable", { version: update.version })}
                hint={
                  installed
                    ? t("settings.restartToFinish")
                    : progress
                      ? t("settings.installing", { percent })
                      : update.notes ?? undefined
                }
              >
                {installed ? (
                  <Button size="sm" variant="primary" onClick={() => void relaunch()}>
                    {t("settings.restartNow")}
                  </Button>
                ) : (
                  <Button size="sm" variant="primary" disabled={!!progress} onClick={() => void install()}>
                    <Download size={14} />
                    {t("settings.installUpdate")}
                  </Button>
                )}
              </Field>
            )}
            <Field label={t("settings.checkUpdatesOnStart")}>
              <Switch
                checked={settings.checkUpdatesOnStart}
                onChange={(checkUpdatesOnStart) => void set({ checkUpdatesOnStart })}
                label={t("settings.checkUpdatesOnStart")}
              />
            </Field>
            <Field label={t("settings.updateEndpoint")} hint={t("settings.updateEndpointHint")}>
              <TextSetting value={settings.updateEndpoint} onSave={(updateEndpoint) => void set({ updateEndpoint })} placeholder="https://…/latest.json" className="w-72" />
            </Field>
            <Field label={t("settings.updatePubkey")}>
              <TextSetting value={settings.updatePubkey} onSave={(updatePubkey) => void set({ updatePubkey })} className="w-72 font-mono text-xs" />
            </Field>
          </Section>

          <Section id="browsers" title={t("settings.sections.browsers")}>
            <Field label={t("settings.defaultEngine")} hint={t("settings.defaultEngineHint")}>
              <Segmented
                value={settings.defaultEngine}
                onChange={(defaultEngine) => void set({ defaultEngine })}
                options={[
                  { value: "camouwolf", label: "Camouwolf" },
                  { value: "camoucat", label: "Camoucat" },
                ]}
              />
            </Field>
            <Field label={t("settings.checkBrowserUpdates")}>
              <Switch checked={settings.checkBrowserUpdates} onChange={(checkBrowserUpdates) => void set({ checkBrowserUpdates })} label={t("settings.checkBrowserUpdates")} />
            </Field>
            <Field label={t("settings.autoUpdateBrowsers")} hint={t("settings.autoUpdateBrowsersHint")}>
              <Switch checked={settings.autoUpdateBrowsers} onChange={(autoUpdateBrowsers) => void set({ autoUpdateBrowsers })} label={t("settings.autoUpdateBrowsers")} />
            </Field>
            <Field label={t("settings.removeOldBrowsers")} hint={t("settings.removeOldBrowsersHint")}>
              <Switch checked={settings.removeOldBrowsers} onChange={(removeOldBrowsers) => void set({ removeOldBrowsers })} label={t("settings.removeOldBrowsers")} />
            </Field>
            <Field label={t("settings.includePrerelease")} hint={t("settings.includePrereleaseHint")}>
              <Switch checked={settings.includePrerelease} onChange={(includePrerelease) => void set({ includePrerelease })} label={t("settings.includePrerelease")} />
            </Field>
            <Field label={t("settings.autoUpdateGeoip")} hint={t("settings.autoUpdateGeoipHint")}>
              <Switch checked={settings.autoUpdateGeoip} onChange={(autoUpdateGeoip) => void set({ autoUpdateGeoip })} label={t("settings.autoUpdateGeoip")} />
            </Field>
            <Field label={t("settings.proxyCheckStun")} hint={t("settings.proxyCheckStunHint")}>
              <TextSetting
                value={settings.proxyCheckStun ?? ""}
                onSave={(proxyCheckStun) => void set({ proxyCheckStun })}
                placeholder="stun.l.google.com:19302"
                className="w-72 font-mono text-xs"
              />
            </Field>
            {platform === "linux" && (
              <Field label={t("settings.hiddenVirtualDisplay")} hint={t("settings.hiddenVirtualDisplayHint")}>
                <Switch
                  checked={settings.hiddenVirtualDisplay !== false}
                  onChange={(hiddenVirtualDisplay) => void set({ hiddenVirtualDisplay })}
                  label={t("settings.hiddenVirtualDisplay")}
                />
              </Field>
            )}
            <Field label={t("settings.telemetry")} hint={t("settings.telemetryHint")}>
              <Switch checked={settings.telemetryEnabled} onChange={(telemetryEnabled) => void setForEngine({ telemetryEnabled })} label={t("settings.telemetry")} />
            </Field>
            <Field
              label={t("settings.nodePath")}
              hint={
                <>
                  {t("settings.nodePathHint")}
                  <NodePathWarning />
                </>
              }
            >
              <TextSetting value={settings.nodePath} onSave={(nodePath) => void setForEngine({ nodePath })} placeholder={t("settings.nodePathAuto")} className="w-72 font-mono text-xs" />
            </Field>
            <Field label={t("settings.githubToken")} hint={t("settings.githubTokenHint")}>
              <TextSetting type="password" value={settings.githubToken} onSave={(githubToken) => void setForEngine({ githubToken })} className="w-72 font-mono text-xs" />
            </Field>
          </Section>

          <Section id="protection" title={t("settings.sections.protection")}>
            <Field label={t("settings.requireProxy")} hint={<RequireProxyHint on={settings.requireProxy} />}>
              <Switch checked={!!settings.requireProxy} onChange={(requireProxy) => void set({ requireProxy })} label={t("settings.requireProxy")} />
            </Field>
          </Section>

          <Section id="backup" title={t("settings.sections.backup")}>
            <ProfileSettingsFields settings={settings} set={set} />
          </Section>

          <SyncSettings />

          <SecuritySettings />

          <Section id="logs" title={t("settings.sections.logs")}>
            <Field label={t("settings.logLevel")}>
              <Select
                value={settings.logLevel}
                onChange={(logLevel) => void set({ logLevel })}
                options={[
                  { value: "info", label: t("settings.logLevelInfo") },
                  { value: "debug", label: t("settings.logLevelDebug") },
                  { value: "trace", label: t("settings.logLevelTrace") },
                ]}
              />
            </Field>
            <Field label={t("settings.logRetention")}>
              <Select
                value={String(settings.logRetentionDays)}
                onChange={(v) => void set({ logRetentionDays: Number(v) })}
                options={["3", "7", "14", "30", "90"].map((v) => ({ value: v, label: v }))}
              />
            </Field>
            <Field label={t("settings.exportReport")} hint={t("settings.exportReportHint")}>
              <Button size="sm" onClick={() => navigate("logs")}>
                <ScrollText size={14} />
                {t("settings.viewLogs")}
              </Button>
              <Button size="sm" onClick={() => setReportOpen(true)}>
                <FileArchive size={14} />
                {t("settings.exportReport")}
              </Button>
            </Field>
            {diag && (
              <div className="border-t border-line">
                <div className="px-5 pt-3 text-sm font-medium">{t("settings.diagnostics")}</div>
                <DiagnosticsTable d={diag} />
              </div>
            )}
          </Section>

          <Section id="data" title={t("settings.sections.data")}>
            <Field label={t("settings.dataFolder")} hint={<span className="selectable font-mono">{info.paths.root}</span>}>
              <Button size="sm" onClick={() => void api.openAppFolder("data").catch((e) => toast("error", errorMessage(e)))}>
                <FolderOpen size={14} />
                {t("common.open")}
              </Button>
            </Field>
            <Field label={t("settings.portable")} hint={info.portable ? t("settings.portableOn") : t("settings.portableOff")}>
              <span className={cx("rounded-md px-2 py-0.5 text-xs font-medium", info.portable ? "bg-success/15 text-success" : "bg-panel-2 text-muted")}>
                {info.portable ? t("common.on") : t("common.off")}
              </span>
            </Field>
            <Field label={t("settings.resetAll")}>
              <Button size="sm" variant="danger" onClick={() => setConfirmReset(true)}>
                {t("common.reset")}
              </Button>
            </Field>
          </Section>
        </div>
      </div>
      <Dialog
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        title={t("settings.resetAll")}
        footer={
          <>
            <Button onClick={() => setConfirmReset(false)}>{t("common.cancel")}</Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmReset(false);
                void api
                  .resetSettings()
                  .then(setSettingsLocal)
                  .catch((e) => toast("error", errorMessage(e)));
              }}
            >
              {t("common.reset")}
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">{t("settings.resetConfirm")}</p>
      </Dialog>
    </div>
  );
}
