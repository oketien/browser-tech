/**
 * Browser builds, downloads and the GeoIP database, as the window sees them.
 * Kept outside the page so a download keeps its progress across page changes.
 */
import { create } from "zustand";
import i18n from "@/lib/i18n";
import { localeOf } from "@/lib/languages";
import {
  type BrowserJobEvent,
  type EngineEvent,
  type EngineId,
  type EngineInfo,
  type EngineStatus,
  engineApi,
  errorMessage,
  events,
  type GeoipJobEvent,
  type GeoipStatus,
  type InstalledBuild,
  on,
  type UpdateCheck,
} from "@/lib/ipc";
import { useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";

export interface JobState extends BrowserJobEvent {
  startedAt: number;
}

interface BrowsersState {
  status: EngineStatus | null;
  info: EngineInfo | null;
  installed: InstalledBuild[];
  loaded: boolean;
  loading: boolean;
  loadError: string | null;
  jobs: Record<string, JobState>;
  updates: UpdateCheck[] | null;
  geoip: GeoipStatus | null;
  geoipJob: GeoipJobEvent | null;

  refresh: () => Promise<void>;
  refreshGeoip: () => Promise<void>;
  install: (engine: EngineId, id?: string, replace?: boolean) => Promise<void>;
  cancel: (jobId: string) => Promise<void>;
  remove: (engine: EngineId, id: string) => Promise<void>;
  checkUpdates: () => Promise<UpdateCheck[] | null>;
  updateGeoip: (force?: boolean) => Promise<void>;
}

const t = (key: string, opts: Record<string, unknown> = {}) => i18n.t(key, opts) as string;

function fail(e: unknown) {
  useApp.getState().toast("error", t("errors.generic", { message: errorMessage(e) }));
}

export const useBrowsers = create<BrowsersState>((set, get) => ({
  status: null,
  info: null,
  installed: [],
  loaded: false,
  loading: false,
  loadError: null,
  jobs: {},
  updates: null,
  geoip: null,
  geoipJob: null,

  refresh: async () => {
    set({ loading: true });
    try {
      const [info, installed, jobs] = await Promise.all([engineApi.info(), engineApi.installed(), engineApi.jobs()]);
      // Jobs the engine still runs that this window has not seen (a reload).
      const known = { ...get().jobs };
      for (const j of jobs) {
        if (!known[j.jobId]) known[j.jobId] = { type: "browser-job", ...j, startedAt: Date.now() };
      }
      set({ info, installed, jobs: known, loaded: true, loadError: null });
    } catch (e) {
      set({ loadError: errorMessage(e), loaded: true });
    } finally {
      set({ loading: false, status: await engineApi.status().catch(() => get().status) });
    }
  },

  refreshGeoip: async () => {
    try {
      set({ geoip: await engineApi.geoipStatus() });
    } catch {
      /* the page shows the engine error */
    }
  },

  install: async (engine, id, replace = false) => {
    try {
      const r = await engineApi.install(engine, id, replace);
      set((s) => ({
        jobs: s.jobs[r.jobId]
          ? s.jobs
          : {
              ...s.jobs,
              [r.jobId]: { type: "browser-job", jobId: r.jobId, engine, versionId: r.versionId, phase: "download", startedAt: Date.now() },
            },
      }));
    } catch (e) {
      fail(e);
    }
  },

  cancel: async (jobId) => {
    try {
      await engineApi.cancel(jobId);
    } catch (e) {
      fail(e);
    }
  },

  remove: async (engine, id) => {
    try {
      await engineApi.remove(engine, id);
    } catch (e) {
      // The engine refuses a build a browser runs from: name the profiles.
      const names = await runningOn(engine, id);
      if (names.length) useApp.getState().toast("error", t("browsers.removeRefusedRunning", { version: id, names: names.join(", ") }));
      else fail(e);
      return;
    }
    try {
      const { settings, updateSettings } = useApp.getState();
      if (settings?.defaultBrowserVersions[engine] === id) {
        // Settings merge this map key by key: only null takes the key away.
        await updateSettings({ defaultBrowserVersions: { ...settings.defaultBrowserVersions, [engine]: null } });
      }
      useApp.getState().toast("success", t("browsers.removed", { version: id }));
      await get().refresh();
    } catch (e) {
      fail(e);
    }
  },

  checkUpdates: async () => {
    try {
      const updates = await engineApi.checkUpdates();
      set({ updates });
      return updates;
    } catch (e) {
      fail(e);
      return null;
    }
  },

  updateGeoip: async (force = false) => {
    try {
      const r = await engineApi.geoipUpdate(force);
      set({ geoip: r.status });
      useApp.getState().toast("success", r.updated ? t("geoip.updated") : t("geoip.current"));
    } catch (e) {
      set({ geoipJob: null });
      fail(e);
    }
  },
}));

function onEngineEvent(event: EngineEvent) {
  const store = useBrowsers.getState();
  const app = useApp.getState();
  if (event.type === "geoip-job") {
    useBrowsers.setState({ geoipJob: event.phase === "download" ? event : null, ...(event.status ? { geoip: event.status } : {}) });
    return;
  }
  if (event.type !== "browser-job") return;
  const prev = store.jobs[event.jobId];
  const merged: JobState = { ...prev, ...event, startedAt: prev?.startedAt ?? Date.now() };
  if (event.phase === "done" || event.phase === "error" || event.phase === "cancelled") {
    const { [event.jobId]: _gone, ...rest } = store.jobs;
    useBrowsers.setState({ jobs: rest });
    const name = `${event.engine === "camouwolf" ? "Camouwolf" : "Camoucat"} ${event.versionId}`;
    if (event.phase === "done") {
      app.toast("success", t("browsers.installedToast", { name }));
      app.sound("success");
      void store.refresh();
    } else if (event.phase === "error") {
      app.toast("error", t("browsers.installFailed", { name, message: event.error ?? "" }));
      app.sound("error");
    }
    return;
  }
  useBrowsers.setState({ jobs: { ...store.jobs, [event.jobId]: merged } });
}

/** Subscribe once, at app start. */
export function subscribeBrowserEvents(): () => void {
  const subs = [
    on<EngineEvent>(events.engine, onEngineEvent),
    on<EngineStatus>(events.engineStatus, (status) => useBrowsers.setState({ status })),
    on<UpdateCheck[]>(events.browserUpdates, (updates) => {
      useBrowsers.setState({ updates });
      const fresh = updates.filter((u) => u.updateAvailable && u.newestInstalled);
      if (fresh.length && !useApp.getState().settings?.autoUpdateBrowsers) {
        useApp
          .getState()
          .toast("info", t("browsers.updateToast", { list: fresh.map((u) => `${u.engine} ${u.latest?.id}`).join(", ") }));
      }
    }),
  ];
  return () => subs.forEach((p) => void p.then((f) => f()));
}

/* ------------------------------------------------------------ helpers */

/** Names of the profiles whose browser runs from a build now (asked fresh: the page's list is older). */
export async function runningOn(engine: EngineId, id: string): Promise<string[]> {
  try {
    const build = (await engineApi.installed(engine)).find((b) => b.id === id);
    const profiles = useProfiles.getState().profiles;
    return (build?.inUseBy ?? []).map((p) => profiles[p]?.name ?? p);
  } catch {
    return [];
  }
}

export function formatBytes(n: number | null | undefined): string {
  if (!n || n <= 0) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatDate(iso: string | null | undefined, lang: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString(localeOf(lang), { dateStyle: "medium" });
}

/** The build new profiles of `engine` use: the chosen default, else the newest installed. */
export function defaultBuild(installed: InstalledBuild[], engine: EngineId, chosen?: string): InstalledBuild | null {
  const mine = installed.filter((b) => b.engine === engine && b.healthy);
  return mine.find((b) => b.id === chosen) ?? mine.find((b) => !b.prerelease) ?? mine[0] ?? null;
}
