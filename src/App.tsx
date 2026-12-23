import { Blocks, Bot, Cookie, Globe, Network, Users } from "lucide-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { CommandPalette } from "@/components/CommandPalette";
import { PromptHost } from "@/components/Prompt";
import { BugReportDialog, ErrorBoundary, Onboarding, OpenLinkDialog, TipBanner, Toasts, WhatsNew } from "@/components/Overlays";
import { checkVault } from "@/components/security/SecuritySettings";
import { LiveViewers } from "@/components/live/LiveViewers";
import { MirrorBar, MirrorDialog } from "@/components/live/Mirror";
import { ShareDialog } from "@/components/live/ShareDialog";
import { Sidebar } from "@/components/Sidebar";
import { SyncSetupDialog } from "@/components/sync/SyncSettings";
import { Button, EmptyState } from "@/components/ui";
import { ResizeHandles, TitleBar } from "@/components/WindowChrome";
import { checkForUpdates, runAction } from "@/lib/actions";
import { subscribeBrowserEvents } from "@/lib/browsers";
import { receiveLinks } from "@/lib/links";
import { wireHandoff } from "@/lib/agent";
import { wireLive } from "@/lib/live";
import { subscribeProfileEvents, useProfiles } from "@/lib/profiles";
import { api, events, on, type Settings } from "@/lib/ipc";
import { comboFromEvent, resolveShortcuts, type ShortcutAction } from "@/lib/shortcuts";
import { type PageId, useApp } from "@/lib/store";
import { BrowsersPage } from "@/pages/BrowsersPage";
import { LogsPage } from "@/pages/LogsPage";
import { CookiesPage } from "@/pages/CookiesPage";
import { ExtensionsPage } from "@/pages/ExtensionsPage";
import { AutomationPage } from "@/pages/AutomationPage";
import { PlaceholderPage } from "@/pages/PlaceholderPage";
import { ProxiesPage } from "@/pages/ProxiesPage";
import { ProfilesPage } from "@/pages/ProfilesPage";
import { SettingsPage } from "@/pages/SettingsPage";
import { TeamsPage } from "@/pages/TeamsPage";
import { recordingShortcut, ShortcutsPage } from "@/pages/ShortcutsPage";

function useTheme() {
  const theme = useApp((s) => s.settings?.theme ?? "system");
  const accent = useApp((s) => s.settings?.accentColor ?? "#6d5efc");
  const scale = useApp((s) => s.settings?.uiScale ?? 1);
  const setDark = useApp((s) => s.setDark);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = theme === "dark" || (theme === "system" && media.matches);
      document.documentElement.classList.toggle("dark", dark);
      setDark(dark);
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme, setDark]);
  useEffect(() => {
    document.documentElement.style.setProperty("--accent", accent);
  }, [accent]);
  useEffect(() => {
    document.documentElement.style.setProperty("--ui-scale", String(scale));
  }, [scale]);
}

function useGlobalShortcuts() {
  const shortcuts = useApp((s) => s.settings?.shortcuts);
  useEffect(() => {
    if (!shortcuts) return;
    const byCombo = new Map<string, ShortcutAction>();
    for (const [id, combo] of Object.entries(resolveShortcuts(shortcuts))) {
      if (combo) byCombo.set(combo, id as ShortcutAction);
    }
    const onKey = (e: KeyboardEvent) => {
      if (recordingShortcut || e.repeat) return;
      const combo = comboFromEvent(e);
      if (!combo) return;
      const action = byCombo.get(combo);
      if (!action) return;
      // Plain typing keys stay with text fields; modifier combos work everywhere.
      e.preventDefault();
      runAction(action);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shortcuts]);
}

function useBackendEvents() {
  useEffect(() => {
    const app = useApp.getState();
    const subs = [
      on<Settings>(events.settingsChanged, (s) => useApp.getState().setSettingsLocal(s)),
      on<string[]>(events.link, (links) => void receiveLinks(links)),
      on<string>(events.tray, (action) => {
        if (action === "settings") app.navigate("settings");
        else if (action === "new-profile") runAction("newProfile");
        else if (action.startsWith("profile:")) {
          app.navigate("profiles");
          useProfiles.getState().setDetails(action.slice("profile:".length));
        }
      }),
    ];
    const unsubBrowsers = subscribeBrowserEvents();
    const unsubProfiles = subscribeProfileEvents();
    return () => {
      subs.forEach((p) => void p.then((f) => f()));
      unsubBrowsers();
      unsubProfiles();
    };
  }, []);
}

/** Things to do once after the window has settings. */
function useStartup() {
  useEffect(() => {
    const { settings, info, setWhatsNewOpen, updateSettings } = useApp.getState();
    if (!settings || !info) return;
    void api.takePendingLinks().then((links) => receiveLinks(links));
    if (settings.onboardingDone && settings.lastSeenVersion && settings.lastSeenVersion !== info.version) {
      setWhatsNewOpen(true);
    }
    if (settings.lastSeenVersion !== info.version) void updateSettings({ lastSeenVersion: info.version });
    if (settings.checkUpdatesOnStart) {
      const timer = window.setTimeout(() => void checkForUpdates(false), 4000);
      return () => window.clearTimeout(timer);
    }
  }, []);
}

const PAGE_ICONS = { profiles: Users, proxies: Network, extensions: Blocks, cookies: Cookie, automation: Bot, browsers: Globe } as const;

function Page({ page }: { page: PageId }) {
  switch (page) {
    case "settings":
      return <SettingsPage />;
    case "logs":
      return <LogsPage />;
    case "shortcuts":
      return <ShortcutsPage />;
    case "browsers":
      return <BrowsersPage />;
    case "profiles":
      return <ProfilesPage />;
    case "proxies":
      return <ProxiesPage />;
    case "automation":
      return <AutomationPage />;
    case "extensions":
      return <ExtensionsPage />;
    case "cookies":
      return <CookiesPage />;
    case "teams":
      return <TeamsPage />;
    default:
      return <PlaceholderPage page={page} icon={PAGE_ICONS[page]} />;
  }
}

export default function App() {
  const { t } = useTranslation();
  const page = useApp((s) => s.page);
  useTheme();
  useGlobalShortcuts();
  useBackendEvents();
  useStartup();
  useEffect(() => wireLive(), []);
  useEffect(() => wireHandoff(), []);
  useEffect(() => void checkVault(), []);

  return (
    <div className="flex h-full flex-col">
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="flex min-w-0 flex-1 flex-col">
          <TipBanner />
          <div className="min-h-0 flex-1">
            <ErrorBoundary
              key={page}
              fallback={(reset) => (
                <EmptyState
                  icon={<span className="text-2xl">!</span>}
                  title={t("errors.boundaryTitle")}
                  body={t("errors.boundaryBody")}
                  action={
                    <Button variant="primary" onClick={reset}>
                      {t("errors.reload")}
                    </Button>
                  }
                />
              )}
            >
              <Page page={page} />
            </ErrorBoundary>
          </div>
        </main>
      </div>
      <CommandPalette />
      <Onboarding />
      <SyncSetupDialog />
      <ShareDialog />
      <MirrorDialog />
      <MirrorBar />
      <LiveViewers />
      <WhatsNew />
      <BugReportDialog />
      <OpenLinkDialog />
      <PromptHost />
      <Toasts />
      <ResizeHandles />
    </div>
  );
}
