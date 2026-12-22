import i18n from "./i18n";
import { api, errorMessage, type UpdateInfo } from "./ipc";
import type { ShortcutAction } from "./shortcuts";
import { useProfiles } from "./profiles";
import { type PageId, useApp } from "./store";

/** Commands the palette offers besides the shortcut actions. */
export type ExtraAction = "checkUpdates" | "exportReport" | "openDataFolder" | "whatsNew" | "onboarding";
export type ActionId = ShortcutAction | ExtraAction;

const NAV: Partial<Record<ActionId, PageId>> = {
  goProfiles: "profiles",
  goProxies: "proxies",
  goExtensions: "extensions",
  goCookies: "cookies",
  goAutomation: "automation",
  goBrowsers: "browsers",
  goTeams: "teams",
  goLogs: "logs",
  goSettings: "settings",
  goShortcuts: "shortcuts",
};

const ZOOM_STEP = 0.1;

/** Why updates are off, in words: no feed at all, or a feed without its key. */
export function updateNotConfiguredText(info: UpdateInfo): string {
  return i18n.t(info.missing === "pubkey" ? "settings.updateMissingPubkey" : "settings.updateNotConfigured");
}

export async function checkForUpdates(manual: boolean): Promise<void> {
  const app = useApp.getState();
  try {
    const info = await api.checkUpdate();
    app.setUpdate(info);
    if (!manual) {
      if (info.available) app.sound("notify");
      return;
    }
    if (!info.configured) app.toast("info", updateNotConfiguredText(info));
    else if (info.available) app.toast("info", i18n.t("settings.updateAvailable", { version: info.version }));
    else app.toast("success", i18n.t("settings.upToDate", { version: info.currentVersion }));
  } catch (e) {
    if (manual) app.toast("error", i18n.t("errors.generic", { message: errorMessage(e) }));
    else void api.log("warn", `update check failed: ${errorMessage(e)}`);
  }
}

export function runAction(id: ActionId): void {
  const app = useApp.getState();
  const page = NAV[id];
  if (page) {
    app.navigate(page);
    return;
  }
  const s = app.settings;
  switch (id) {
    case "commandPalette":
      app.setPaletteOpen(!app.paletteOpen);
      break;
    case "toggleTheme":
      void app.updateSettings({ theme: app.dark ? "light" : "dark" });
      break;
    case "toggleSidebar":
      if (s) void app.updateSettings({ sidebarCollapsed: !s.sidebarCollapsed });
      break;
    case "newProfile":
      app.navigate("profiles");
      useProfiles.getState().openDialog({ kind: "create" });
      break;
    case "search": {
      const field = document.querySelector<HTMLInputElement>("[data-page-search]");
      field?.focus();
      field?.select();
      break;
    }
    case "zoomIn":
      if (s) void app.updateSettings({ uiScale: Math.min(1.4, +(s.uiScale + ZOOM_STEP).toFixed(2)) });
      break;
    case "zoomOut":
      if (s) void app.updateSettings({ uiScale: Math.max(0.8, +(s.uiScale - ZOOM_STEP).toFixed(2)) });
      break;
    case "zoomReset":
      void app.updateSettings({ uiScale: 1 });
      break;
    case "hideWindow":
      void api.hideWindow();
      break;
    case "quit":
      void api.quit();
      break;
    case "checkUpdates":
      app.setPaletteOpen(false);
      void checkForUpdates(true);
      break;
    case "exportReport":
      app.setReportOpen(true);
      break;
    case "openDataFolder":
      app.setPaletteOpen(false);
      void api.openAppFolder("data").catch((e) => app.toast("error", errorMessage(e)));
      break;
    case "whatsNew":
      app.setPaletteOpen(false);
      app.setWhatsNewOpen(true);
      break;
    case "onboarding":
      app.setPaletteOpen(false);
      app.setOnboardingOpen(true);
      break;
  }
}
