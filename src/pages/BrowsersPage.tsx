import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderOpen,
  Globe,
  MapPin,
  Network,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Star,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Button, Card, cx, Dialog, IconButton, Input, PageHeader, Switch } from "@/components/ui";
import { defaultBuild, formatBytes, formatDate, type JobState, runningOn, useBrowsers } from "@/lib/browsers";
import {
  type AvailableList,
  api,
  type EngineDescriptor,
  type EngineId,
  engineApi,
  errorMessage,
  type GeoLookup,
  events,
  type InstalledBuild,
  on,
  type ToolEvent,
  type ToolStatus,
  type VerifyResult,
} from "@/lib/ipc";
import { useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";

const ENGINE_ORDER: EngineId[] = ["camouwolf", "camoucat"];
const OS_NAMES: Record<string, string> = { lin: "Linux", win: "Windows", mac: "macOS" };

export function BrowsersPage() {
  const { t } = useTranslation();
  const { status, info, loaded, loading, loadError, refresh, refreshGeoip, checkUpdates } = useBrowsers();
  const navigate = useApp((s) => s.navigate);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    void refresh();
    void refreshGeoip();
  }, [refresh, refreshGeoip]);

  const descriptors = useMemo(() => {
    const map = new Map(info?.engines.map((e) => [e.id, e]));
    return ENGINE_ORDER.map((id) => map.get(id)).filter((e): e is EngineDescriptor => !!e);
  }, [info]);

  const runCheck = async () => {
    setChecking(true);
    const r = await checkUpdates();
    setChecking(false);
    if (!r) return;
    // An engine GitHub did not answer for is not "on its newest build".
    const failed = r.filter((u) => u.supported && u.error);
    for (const u of failed) {
      const name = descriptors.find((d) => d.id === u.engine)?.title ?? u.engine;
      useApp.getState().toast("error", t("browsers.checkFailed", { name, message: u.error }));
    }
    if (!failed.length && !r.some((u) => u.updateAvailable)) useApp.getState().toast("info", t("browsers.allCurrent"));
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={t("nav.browsers")}
        actions={
          <>
            <Button size="sm" variant="ghost" onClick={() => navigate("settings", "browsers")}>
              <Settings2 size={14} />
              {t("browsers.options")}
            </Button>
            <Button size="sm" disabled={checking || !info} onClick={() => void runCheck()}>
              <RefreshCw size={14} className={checking ? "animate-spin" : ""} />
              {t("browsers.checkUpdates")}
            </Button>
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-5 px-6 py-6">
          {loadError && <EngineProblem message={loadError} onRetry={() => void refresh()} />}
          {!loaded && loading && <p className="text-sm text-muted">{t("browsers.starting")}</p>}
          {descriptors.map((d) => (
            <EngineCard key={d.id} engine={d} />
          ))}
          {info && <GeoipCard />}
          {info && <ToolsCard />}
          {info && (
            <p className="text-xs text-muted">
              {t("browsers.engineLine", {
                camoucore: info.camoucoreVersion,
                node: info.nodeVersion,
                telemetry: info.telemetry ? t("browsers.telemetryOn") : t("browsers.telemetryOff"),
              })}
              {status?.nodePath ? ` · ${status.nodePath}` : ""}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function EngineProblem({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation();
  const navigate = useApp((s) => s.navigate);
  const [busy, setBusy] = useState(false);
  return (
    <Card className="flex items-start gap-3 border-warning/40 p-4">
      <AlertTriangle size={20} className="mt-0.5 shrink-0 text-warning" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{t("browsers.engineDown")}</p>
        <p className="mt-1 break-words text-sm text-muted">{message}</p>
        <div className="mt-3 flex gap-2">
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void engineApi
                .restart()
                .catch(() => {})
                .finally(() => {
                  setBusy(false);
                  onRetry();
                });
            }}
          >
            <RefreshCw size={14} className={busy ? "animate-spin" : ""} />
            {t("browsers.retry")}
          </Button>
          <Button size="sm" onClick={() => navigate("settings", "browsers")}>
            {t("browsers.setNodePath")}
          </Button>
        </div>
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------ engine card */

function EngineCard({ engine }: { engine: EngineDescriptor }) {
  const { t, i18n } = useTranslation();
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const allInstalled = useBrowsers((s) => s.installed);
  const allJobs = useBrowsers((s) => s.jobs);
  const updates = useBrowsers((s) => s.updates);
  const install = useBrowsers((s) => s.install);
  const [pickerOpen, setPickerOpen] = useState(false);

  const installed = useMemo(() => allInstalled.filter((b) => b.engine === engine.id), [allInstalled, engine.id]);
  const jobs = useMemo(() => Object.values(allJobs).filter((j) => j.engine === engine.id), [allJobs, engine.id]);
  const update = updates?.find((u) => u.engine === engine.id);
  if (!settings) return null;

  const isDefaultEngine = settings.defaultEngine === engine.id;
  const current = defaultBuild(installed, engine.id, settings.defaultBrowserVersions[engine.id]);
  const coreLabel = engine.core === "chromium" ? "Chromium" : "Firefox";

  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-3 border-b border-line px-5 py-4">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-panel-2 text-accent">
          <Globe size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="font-semibold">{engine.title}</h2>
            <span className="rounded-md bg-panel-2 px-1.5 py-0.5 text-[11px] text-muted">{coreLabel}</span>
            {isDefaultEngine && (
              <span className="rounded-md bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-accent">
                {t("browsers.defaultEngine")}
              </span>
            )}
          </div>
          <p className="text-xs text-muted">
            {engine.supported
              ? t("browsers.platform", { os: OS_NAMES[engine.os] ?? engine.os, arch: engine.arch, repo: engine.repo })
              : t("browsers.unsupported", { os: OS_NAMES[engine.os] ?? engine.os })}
          </p>
        </div>
        {!isDefaultEngine && (
          <Button size="sm" variant="ghost" onClick={() => void updateSettings({ defaultEngine: engine.id })}>
            {t("browsers.makeDefaultEngine")}
          </Button>
        )}
        <Button size="sm" variant="primary" disabled={!engine.supported} onClick={() => setPickerOpen(true)}>
          <Download size={14} />
          {t("browsers.download")}
        </Button>
      </div>

      {update?.updateAvailable && update.latest && update.newestInstalled && !jobs.some((j) => j.versionId === update.latest?.id) && (
        <div className="flex items-center gap-3 border-b border-line bg-accent/10 px-5 py-2.5 text-sm">
          <span className="flex-1">
            {t("browsers.updateAvailable", { version: update.latest.id, current: update.newestInstalled })}
          </span>
          <Button size="sm" variant="primary" onClick={() => void install(engine.id, update.latest?.id)}>
            {t("browsers.updateNow")}
          </Button>
        </div>
      )}

      {jobs.map((j) => (
        <JobRow key={j.jobId} job={j} />
      ))}

      {installed.length === 0 && jobs.length === 0 ? (
        <div className="px-5 py-6 text-center text-sm text-muted">
          {t("browsers.noneInstalled", { name: engine.title })}
          {engine.supported && (
            <div className="mt-3">
              <Button size="sm" variant="primary" onClick={() => void install(engine.id)}>
                <Download size={14} />
                {t("browsers.installLatest")}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <ul className="divide-y divide-line">
          {installed.map((b) => (
            <BuildRow
              key={b.id}
              build={b}
              isDefault={current?.id === b.id}
              chosen={settings.defaultBrowserVersions[engine.id] === b.id}
              busy={jobs.some((j) => j.versionId === b.id)}
              lang={i18n.language}
            />
          ))}
        </ul>
      )}
      {pickerOpen && <VersionPicker engine={engine} installed={installed} onClose={() => setPickerOpen(false)} />}
    </Card>
  );
}

function JobRow({ job }: { job: JobState }) {
  const { t } = useTranslation();
  const cancel = useBrowsers((s) => s.cancel);
  const pct =
    job.phase === "extract" && job.totalEntries
      ? Math.min(100, ((job.entries ?? 0) / job.totalEntries) * 100)
      : job.total
        ? Math.min(100, ((job.downloaded ?? 0) / job.total) * 100)
        : 0;
  const measured = job.phase === "download" || job.phase === "extract";
  const eta =
    job.phase === "download" && job.speed && job.total ? Math.max(0, Math.round((job.total - (job.downloaded ?? 0)) / job.speed)) : null;
  return (
    <div className="border-b border-line px-5 py-3">
      <div className="flex items-center gap-3 text-sm">
        <span className="font-medium">{job.versionId}</span>
        <span className="text-muted">{t(`browsers.phase.${job.phase}`)}</span>
        <span className="ml-auto tabular-nums text-xs text-muted">
          {job.phase === "download" &&
            `${formatBytes(job.downloaded)} / ${formatBytes(job.total)} · ${formatBytes(job.speed)}/s${eta !== null ? ` · ${formatEta(eta)}` : ""}`}
          {job.phase === "extract" && job.totalEntries ? `${job.entries ?? 0} / ${job.totalEntries}` : ""}
        </span>
        {measured && (
          <IconButton label={t("common.cancel")} onClick={() => void cancel(job.jobId)}>
            <X size={15} />
          </IconButton>
        )}
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-panel-2">
        <div
          className={cx("h-full rounded-full bg-accent transition-[width]", !measured && "animate-pulse")}
          style={{ width: measured ? `${pct}%` : "100%" }}
        />
      </div>
    </div>
  );
}

function formatEta(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  return m < 60 ? `${m}m ${seconds % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function BuildRow({
  build,
  isDefault,
  chosen,
  busy,
  lang,
}: {
  build: InstalledBuild;
  isDefault: boolean;
  chosen: boolean;
  busy: boolean;
  lang: string;
}) {
  const { t } = useTranslation();
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const toast = useApp((s) => s.toast);
  const { install, remove } = useBrowsers();
  const [verifying, setVerifying] = useState(false);
  const [result, setResult] = useState<VerifyResult | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // Profiles open on this build when the Remove dialog opened: it is not removed under them.
  const [running, setRunning] = useState<string[]>([]);
  // Profiles pinned to this build fall back to the engine's default once it is gone.
  // A new array every call: compared by its items, or each store change re-renders without end.
  const users = useProfiles(
    useShallow((st) => Object.values(st.profiles).filter((p) => !p.deletedAt && p.engine === build.engine && p.browserVersion === build.id).map((p) => p.name)),
  );

  const setDefault = () => {
    if (!settings) return;
    void updateSettings({ defaultBrowserVersions: { ...settings.defaultBrowserVersions, [build.engine]: build.id } });
  };

  const verify = async () => {
    setVerifying(true);
    try {
      const r = await engineApi.verify(build.engine, build.id);
      setResult(r);
      if (!r.ok) toast("error", t("browsers.verifyBad"));
      // Builds installed by older versions of the app have no hashes: only sizes were compared.
      else toast("success", r.hashed ? t("browsers.verifyOk", { count: r.checked }) : t("browsers.verifyOkSizes", { count: r.checked }));
    } catch (e) {
      toast("error", t("errors.generic", { message: errorMessage(e) }));
    } finally {
      setVerifying(false);
    }
  };

  const broken = !build.healthy || (result !== null && !result.ok);

  return (
    <li className="flex items-center gap-3 px-5 py-3">
      <button
        type="button"
        title={isDefault ? t("browsers.isDefaultVersion") : t("browsers.makeDefaultVersion")}
        aria-label={isDefault ? t("browsers.isDefaultVersion") : t("browsers.makeDefaultVersion")}
        onClick={setDefault}
        className={cx("shrink-0", isDefault ? "text-accent" : "text-muted hover:text-fg")}
      >
        <Star size={16} fill={isDefault ? "currentColor" : "none"} />
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium tabular-nums">{build.id}</span>
          {build.prerelease && <Badge tone="warning">{t("browsers.prerelease")}</Badge>}
          {isDefault && <Badge tone="accent">{chosen ? t("browsers.defaultChosen") : t("browsers.defaultAuto")}</Badge>}
          {build.verified ? (
            <span title={t("browsers.sha256Verified")} className="text-success">
              <ShieldCheck size={14} />
            </span>
          ) : (
            <Badge tone="warning">{t("browsers.unverified")}</Badge>
          )}
          {broken && <Badge tone="danger">{t("browsers.broken")}</Badge>}
          {result?.ok && (
            <span className="text-success">
              <CheckCircle2 size={14} />
            </span>
          )}
        </div>
        <p className="mt-0.5 text-xs text-muted">
          {t("browsers.buildLine", {
            size: formatBytes(build.size),
            installed: formatDate(build.installedAt, lang),
            released: formatDate(build.releaseDate, lang),
          })}
          {result && !result.ok && ` · ${t("browsers.verifyDetail", { missing: result.missingCount, changed: result.changedCount })}`}
        </p>
      </div>
      <IconButton label={t("browsers.verify")} disabled={verifying || busy} onClick={() => void verify()}>
        <ShieldCheck size={15} className={verifying ? "animate-pulse" : ""} />
      </IconButton>
      <IconButton label={t("browsers.repair")} disabled={busy} onClick={() => void install(build.engine, build.id, true)}>
        <Wrench size={15} />
      </IconButton>
      <IconButton label={t("browsers.openFolder")} onClick={() => void api.revealPath(build.executable).catch(() => {})}>
        <FolderOpen size={15} />
      </IconButton>
      <IconButton
        label={t("browsers.remove")}
        disabled={busy}
        onClick={() => {
          setRunning([]);
          setConfirmRemove(true);
          void runningOn(build.engine, build.id).then(setRunning);
        }}
        className="hover:text-danger"
      >
        <Trash2 size={15} />
      </IconButton>
      <Dialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        title={t("browsers.removeTitle", { version: build.id })}
        footer={
          <>
            <Button onClick={() => setConfirmRemove(false)}>{t("common.cancel")}</Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmRemove(false);
                void remove(build.engine, build.id);
              }}
            >
              {t("browsers.remove")}
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">{t("browsers.removeBody", { size: formatBytes(build.size) })}</p>
        {users.length > 0 && (
          <p className="mt-2 text-sm text-warning">
            {t("browsers.removeUsedBy", { count: users.length, names: users.slice(0, 5).join(", ") + (users.length > 5 ? "…" : "") })}
          </p>
        )}
        {running.length > 0 && (
          <p className="mt-2 text-sm text-danger">
            {t("browsers.removeRunning", { names: running.slice(0, 5).join(", ") + (running.length > 5 ? "…" : "") })}
          </p>
        )}
      </Dialog>
    </li>
  );
}

function Badge({ tone, children }: { tone: "accent" | "warning" | "danger"; children: React.ReactNode }) {
  return (
    <span
      className={cx(
        "rounded-md px-1.5 py-0.5 text-[11px] font-medium",
        tone === "accent" && "bg-accent/15 text-accent",
        tone === "warning" && "bg-warning/15 text-warning",
        tone === "danger" && "bg-danger/15 text-danger",
      )}
    >
      {children}
    </span>
  );
}

/* ------------------------------------------------------------ version picker */

function VersionPicker({ engine, installed, onClose }: { engine: EngineDescriptor; installed: InstalledBuild[]; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const settings = useApp((s) => s.settings);
  const jobs = useBrowsers((s) => s.jobs);
  const install = useBrowsers((s) => s.install);
  const [list, setList] = useState<AvailableList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showPre, setShowPre] = useState(settings?.includePrerelease ?? false);
  const [loading, setLoading] = useState(false);

  const load = async (refresh: boolean) => {
    setLoading(true);
    setError(null);
    try {
      setList(await engineApi.available(engine.id, refresh));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(false);
    // biome-ignore lint: load once per engine
  }, [engine.id]);

  const versions = (list?.versions ?? []).filter((v) => showPre || !v.prerelease);
  const installedIds = new Set(installed.map((b) => b.id));
  const running = new Set(Object.values(jobs).map((j) => `${j.engine}/${j.versionId}`));

  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-2xl"
      title={t("browsers.pickerTitle", { name: engine.title })}
      footer={
        <div className="flex w-full items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={showPre} onChange={setShowPre} label={t("browsers.showPrerelease")} />
            {t("browsers.showPrerelease")}
          </label>
          <span className="flex-1" />
          <Button size="sm" disabled={loading} onClick={() => void load(true)}>
            <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
            {t("browsers.reload")}
          </Button>
          <Button size="sm" onClick={onClose}>
            {t("common.close")}
          </Button>
        </div>
      }
    >
      {error && <p className="text-sm text-danger">{error}</p>}
      {list?.stale && (
        <p className="mb-2 text-xs text-warning">{t("browsers.staleList", { date: formatDate(list.checkedAt, i18n.language) })}</p>
      )}
      {!list && loading && <p className="text-sm text-muted">{t("browsers.loadingList")}</p>}
      {list && versions.length === 0 && <p className="text-sm text-muted">{t("browsers.noVersions")}</p>}
      <ul className="divide-y divide-line">
        {versions.map((v, i) => {
          const have = installedIds.has(v.id);
          const busy = running.has(`${engine.id}/${v.id}`);
          return (
            <li key={v.id} className="flex items-center gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-sm">
                  <span className="font-medium tabular-nums">{v.id}</span>
                  {i === 0 && !v.prerelease && <Badge tone="accent">{t("browsers.latest")}</Badge>}
                  {v.prerelease && <Badge tone="warning">{t("browsers.prerelease")}</Badge>}
                  {!v.sha256 && <Badge tone="warning">{t("browsers.noChecksum")}</Badge>}
                </div>
                <p className="text-xs text-muted">
                  {formatDate(v.date, i18n.language)} · {formatBytes(v.size)}
                </p>
              </div>
              {have ? (
                <span className="flex items-center gap-1 text-xs text-success">
                  <CheckCircle2 size={14} />
                  {t("browsers.installed")}
                </span>
              ) : (
                <Button size="sm" variant="primary" disabled={busy} onClick={() => void install(engine.id, v.id)}>
                  <Download size={14} />
                  {busy ? t("browsers.phase.download") : t("browsers.download")}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}

/* ------------------------------------------------------------ GeoIP */

function GeoipCard() {
  const { t, i18n } = useTranslation();
  const { geoip, geoipJob, updateGeoip } = useBrowsers();
  const [busy, setBusy] = useState(false);
  const [ip, setIp] = useState("");
  const [lookup, setLookup] = useState<GeoLookup | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);

  const run = async (force: boolean) => {
    setBusy(true);
    await updateGeoip(force);
    setBusy(false);
  };

  const doLookup = async () => {
    setLooking(true);
    setLookupError(null);
    try {
      setLookup(await engineApi.geoipLookup(ip.trim() || undefined));
    } catch (e) {
      setLookup(null);
      setLookupError(errorMessage(e));
    } finally {
      setLooking(false);
    }
  };

  const pct = geoipJob?.total ? Math.min(100, ((geoipJob.downloaded ?? 0) / geoipJob.total) * 100) : 0;

  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-3 border-b border-line px-5 py-4">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-panel-2 text-accent">
          <MapPin size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold">{t("geoip.title")}</h2>
          <p className="text-xs text-muted">{t("geoip.subtitle")}</p>
        </div>
        <Button size="sm" variant={geoip?.installed ? "secondary" : "primary"} disabled={busy || !!geoipJob} onClick={() => void run(!!geoip?.installed)}>
          <Download size={14} />
          {geoip?.installed ? t("geoip.updateNow") : t("geoip.download")}
        </Button>
      </div>
      <div className="space-y-3 px-5 py-4 text-sm">
        {geoipJob ? (
          <div>
            <div className="flex justify-between text-xs text-muted">
              <span>{t("geoip.downloading")}</span>
              <span className="tabular-nums">
                {formatBytes(geoipJob.downloaded)} / {formatBytes(geoipJob.total)}
              </span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-panel-2">
              <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${pct}%` }} />
            </div>
          </div>
        ) : geoip?.installed ? (
          <p className="text-muted">
            {t("geoip.statusLine", {
              source: geoip.source,
              size: formatBytes(geoip.size),
              built: formatDate(geoip.buildDate, i18n.language),
              checked: formatDate(geoip.checkedAt, i18n.language),
            })}
            {geoip.needsUpdate && <span className="ml-2 text-warning">{t("geoip.stale")}</span>}
          </p>
        ) : (
          <p className="text-muted">{t("geoip.notInstalled")}</p>
        )}

        <div className="flex gap-2">
          <Input
            className="flex-1"
            value={ip}
            placeholder={t("geoip.ipPlaceholder")}
            onChange={(e) => setIp(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void doLookup()}
            disabled={!geoip?.installed}
          />
          <Button disabled={!geoip?.installed || looking} onClick={() => void doLookup()}>
            {looking ? t("geoip.looking") : t("geoip.lookup")}
          </Button>
        </div>
        {lookupError && <p className="text-danger">{lookupError}</p>}
        {lookup && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg bg-panel-2 px-4 py-3 text-xs">
            <dt className="text-muted">IP</dt>
            <dd className="tabular-nums">{lookup.ip}</dd>
            <dt className="text-muted">{t("geoip.locale")}</dt>
            <dd>{lookup.locale}</dd>
            <dt className="text-muted">{t("geoip.timezone")}</dt>
            <dd>{lookup.timezone}</dd>
            <dt className="text-muted">{t("geoip.position")}</dt>
            <dd className="tabular-nums">
              {lookup.latitude.toFixed(4)}, {lookup.longitude.toFixed(4)}
            </dd>
          </dl>
        )}
      </div>
    </Card>
  );
}

/** Xray-core and wireproxy-awg: downloaded when a link or VPN first needs them, or here. */
function ToolsCard() {
  const { t, i18n } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [tools, setTools] = useState<ToolStatus[]>([]);
  const [jobs, setJobs] = useState<Partial<Record<ToolStatus["id"], ToolEvent>>>({});
  const [checking, setChecking] = useState(false);

  const load = async (check: boolean) => {
    setChecking(check);
    try {
      const list = await engineApi.tools(check);
      setTools(list);
      // A check GitHub refused leaves "latest" empty: the rows would read as current.
      const failed = list.filter((x) => x.checkError);
      if (failed.length) toast("error", t("tools.checkFailed", { message: failed.map((x) => `${x.title}: ${x.checkError}`).join("; ") }));
    } catch (e) {
      toast("error", errorMessage(e));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void load(false);
    const off = on<ToolEvent>(events.engine, (e) => {
      if (e.type !== "tool-progress") return;
      setJobs((j) => ({ ...j, [e.tool]: e.phase === "done" || e.phase === "error" ? undefined : e }));
      if (e.phase === "done") void load(false);
      if (e.phase === "error") toast("error", e.error ?? "");
    });
    return () => void off.then((f) => f());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const install = (id: ToolStatus["id"]) =>
    engineApi.installTool(id).catch(() => {
      // Reported by the "error" event.
    });

  const remove = async (id: ToolStatus["id"]) => {
    try {
      await engineApi.removeTool(id);
      await load(false);
    } catch (e) {
      toast("error", errorMessage(e));
    }
  };

  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-3 border-b border-line px-5 py-4">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-panel-2 text-accent">
          <Network size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold">{t("tools.title")}</h2>
          <p className="text-xs text-muted">{t("tools.subtitle")}</p>
        </div>
        <Button size="sm" disabled={checking} onClick={() => void load(true)}>
          <RefreshCw size={14} className={checking ? "animate-spin" : ""} />
          {t("tools.checkUpdates")}
        </Button>
      </div>
      <div className="divide-y divide-line">
        {tools.map((tool) => {
          const job = jobs[tool.id];
          const pct = job?.total ? Math.min(100, ((job.downloaded ?? 0) / job.total) * 100) : 0;
          const outdated = !!tool.installed && !!tool.latest && tool.latest !== tool.installed;
          return (
            <div key={tool.id} className="flex items-center gap-3 px-5 py-3 text-sm">
              <div className="min-w-0 flex-1">
                <div className="font-medium">
                  {tool.title}
                  <span className="ml-2 text-xs font-normal text-muted">{t(`tools.use.${tool.id}`)}</span>
                </div>
                {job ? (
                  <div className="mt-1">
                    <div className="flex justify-between text-xs text-muted">
                      <span>{t(`tools.phase.${job.phase}`)}</span>
                      {job.phase === "download" && (
                        <span className="tabular-nums">
                          {formatBytes(job.downloaded)} / {formatBytes(job.total)}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-panel-2">
                      <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${job.phase === "download" ? pct : 100}%` }} />
                    </div>
                  </div>
                ) : (
                  <div className="text-xs text-muted">
                    {!tool.supported
                      ? t("tools.unsupported")
                      : tool.installed
                        ? t("tools.installed", { version: tool.installed, date: formatDate(tool.installedAt, i18n.language) })
                        : t("tools.notInstalled")}
                    {outdated && <span className="ml-2 text-warning">{t("tools.newer", { version: tool.latest })}</span>}
                    {tool.installed && !outdated && tool.latest && <span className="ml-2 text-success">{t("tools.upToDate")}</span>}
                    {tool.checkError && (
                      <span className="ml-2 text-warning" title={tool.checkError}>
                        {t("tools.checkFailedShort")}
                      </span>
                    )}
                  </div>
                )}
              </div>
              {tool.supported && !job && (
                <>
                  {tool.installed && (
                    <IconButton label={t("tools.remove")} onClick={() => void remove(tool.id)}>
                      <Trash2 size={15} />
                    </IconButton>
                  )}
                  <Button size="sm" variant={tool.installed && !outdated ? "secondary" : "primary"} onClick={() => void install(tool.id)}>
                    <Download size={14} />
                    {!tool.installed ? t("tools.install") : outdated ? t("tools.update") : t("tools.reinstall")}
                  </Button>
                </>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}
