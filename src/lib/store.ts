import { create } from "zustand";
import i18n, { setLanguage } from "./i18n";
import { type AppInfo, api, errorMessage, type Settings, type SettingsPatch, type UpdateInfo } from "./ipc";
import { playSound, type SoundKind } from "./sound";

export type PageId =
  | "profiles"
  | "proxies"
  | "extensions"
  | "cookies"
  | "automation"
  | "browsers"
  | "teams"
  | "logs"
  | "settings"
  | "shortcuts";

export interface Toast {
  id: number;
  kind: "success" | "error" | "info";
  message: string;
  /** An optional button, such as "Undo"; clicking it also closes the toast. */
  action?: { label: string; run: () => void };
}

interface AppState {
  info: AppInfo | null;
  settings: Settings | null;
  page: PageId;
  /** Settings section to scroll to after navigating. */
  settingsSection: string | null;
  paletteOpen: boolean;
  onboardingOpen: boolean;
  whatsNewOpen: boolean;
  reportOpen: boolean;
  pendingLinks: string[];
  update: UpdateInfo | null;
  toasts: Toast[];
  /** Effective dark mode after resolving "system". */
  dark: boolean;

  init: (info: AppInfo, settings: Settings) => void;
  setSettingsLocal: (settings: Settings) => void;
  updateSettings: (patch: SettingsPatch) => Promise<void>;
  navigate: (page: PageId, section?: string) => void;
  setPaletteOpen: (open: boolean) => void;
  setOnboardingOpen: (open: boolean) => void;
  setWhatsNewOpen: (open: boolean) => void;
  setReportOpen: (open: boolean) => void;
  addLinks: (links: string[]) => void;
  clearLinks: () => void;
  setUpdate: (u: UpdateInfo | null) => void;
  setDark: (dark: boolean) => void;
  toast: (kind: Toast["kind"], message: string, action?: Toast["action"]) => void;
  dismissToast: (id: number) => void;
  sound: (kind: SoundKind) => void;
}

let toastSeq = 0;

export const useApp = create<AppState>((set, get) => ({
  info: null,
  settings: null,
  page: "profiles",
  settingsSection: null,
  paletteOpen: false,
  onboardingOpen: false,
  whatsNewOpen: false,
  reportOpen: false,
  pendingLinks: [],
  update: null,
  toasts: [],
  dark: true,

  init: (info, settings) => {
    void setLanguage(settings.language);
    set({ info, settings, onboardingOpen: !settings.onboardingDone });
  },

  setSettingsLocal: (settings) => {
    // Always, even when it looks current: going back to the shown language
    // while another one is still loading must cancel that one.
    void setLanguage(settings.language);
    set({ settings });
  },

  updateSettings: async (patch) => {
    const prev = get().settings;
    if (!prev) return;
    // Show the change at once; the saved copy from Rust replaces it.
    const optimistic = { ...prev, ...patch, shortcuts: prev.shortcuts } as Settings;
    if (patch.shortcuts) {
      const merged = { ...prev.shortcuts };
      for (const [k, v] of Object.entries(patch.shortcuts)) {
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      optimistic.shortcuts = merged;
    }
    get().setSettingsLocal(optimistic);
    try {
      const saved = await api.updateSettings(patch);
      get().setSettingsLocal(saved);
    } catch (e) {
      get().setSettingsLocal(prev);
      get().toast("error", i18n.t("errors.generic", { message: errorMessage(e) }));
    }
  },

  navigate: (page, section) => set({ page, settingsSection: section ?? null, paletteOpen: false }),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  setOnboardingOpen: (onboardingOpen) => set({ onboardingOpen }),
  setWhatsNewOpen: (whatsNewOpen) => set({ whatsNewOpen }),
  setReportOpen: (reportOpen) => set({ reportOpen, paletteOpen: false }),
  addLinks: (links) => set((s) => ({ pendingLinks: [...s.pendingLinks, ...links] })),
  clearLinks: () => set({ pendingLinks: [] }),
  setUpdate: (update) => set({ update }),
  setDark: (dark) => set({ dark }),

  toast: (kind, message, action) => {
    const id = ++toastSeq;
    set((s) => ({ toasts: [...s.toasts.slice(-4), { id, kind, message, action }] }));
    if (kind === "error") get().sound("error");
    // A toast with a button stays longer, so there is time to use it.
    setTimeout(() => get().dismissToast(id), kind === "error" || action ? 7000 : 3500);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  sound: (kind) => {
    const s = get().settings;
    if (s?.soundEnabled) playSound(kind, s.soundVolume);
  },
}));
