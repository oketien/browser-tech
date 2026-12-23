import { Command } from "cmdk";
import {
  Check,
  Download,
  FileArchive,
  FolderOpen,
  type LucideIcon,
  Maximize2,
  Minimize2,
  Moon,
  PanelLeft,
  Plus,
  Power,
  RotateCcw,
  Sparkles,
  EyeOff,
  GraduationCap,
  Languages,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { type ActionId, runAction } from "@/lib/actions";
import { LANGUAGES } from "@/lib/languages";
import { formatCombo, resolveShortcuts, type ShortcutAction } from "@/lib/shortcuts";
import { type PageId, useApp } from "@/lib/store";
import { BOTTOM_PAGES, MAIN_PAGES } from "./Sidebar";
import { Kbd } from "./ui";

/** Every page of the side bar has its action (a page without one would do nothing here). */
const NAV_ACTION: Record<PageId, ShortcutAction> = {
  profiles: "goProfiles",
  proxies: "goProxies",
  extensions: "goExtensions",
  cookies: "goCookies",
  automation: "goAutomation",
  browsers: "goBrowsers",
  teams: "goTeams",
  logs: "goLogs",
  settings: "goSettings",
  shortcuts: "goShortcuts",
};

const ACTIONS: { id: ActionId; icon: LucideIcon; label: string }[] = [
  { id: "newProfile", icon: Plus, label: "shortcuts.actions.newProfile" },
  { id: "toggleTheme", icon: Moon, label: "shortcuts.actions.toggleTheme" },
  { id: "toggleSidebar", icon: PanelLeft, label: "shortcuts.actions.toggleSidebar" },
  { id: "zoomIn", icon: Maximize2, label: "shortcuts.actions.zoomIn" },
  { id: "zoomOut", icon: Minimize2, label: "shortcuts.actions.zoomOut" },
  { id: "zoomReset", icon: RotateCcw, label: "shortcuts.actions.zoomReset" },
];

const APP_ACTIONS: { id: ActionId; icon: LucideIcon; label: string }[] = [
  { id: "checkUpdates", icon: Download, label: "palette.checkUpdates" },
  { id: "exportReport", icon: FileArchive, label: "palette.exportReport" },
  { id: "openDataFolder", icon: FolderOpen, label: "palette.openDataFolder" },
  { id: "whatsNew", icon: Sparkles, label: "palette.whatsNew" },
  { id: "onboarding", icon: GraduationCap, label: "palette.onboarding" },
  { id: "hideWindow", icon: EyeOff, label: "shortcuts.actions.hideWindow" },
  { id: "quit", icon: Power, label: "shortcuts.actions.quit" },
];

export function CommandPalette() {
  const { t } = useTranslation();
  const open = useApp((s) => s.paletteOpen);
  const setOpen = useApp((s) => s.setPaletteOpen);
  const overrides = useApp((s) => s.settings?.shortcuts);
  const shortcuts = useMemo(() => (overrides ? resolveShortcuts(overrides) : null), [overrides]);
  const language = useApp((s) => s.settings?.language);
  const [search, setSearch] = useState("");
  // Each opening starts empty, as before the search was kept here.
  useEffect(() => {
    if (!open) setSearch("");
  }, [open]);
  if (!open) return null;

  const combo = (id: ActionId) => {
    const c = shortcuts?.[id as ShortcutAction];
    return c ? <Kbd>{formatCombo(c)}</Kbd> : null;
  };
  const item = (id: ActionId, Icon: LucideIcon, label: string, keywords: string[] = []) => (
    <Command.Item
      key={id}
      value={`${id} ${label}`}
      keywords={keywords}
      onSelect={() => runAction(id)}
      className="flex h-10 cursor-pointer items-center gap-3 rounded-lg px-3 text-sm text-fg data-[selected=true]:bg-accent/15 data-[selected=true]:text-accent"
    >
      <Icon size={16} className="shrink-0 opacity-80" />
      <span className="flex-1 truncate">{label}</span>
      {combo(id)}
    </Command.Item>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-[12vh]"
      onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}
    >
      <Command
        label={t("palette.placeholder")}
        className="animate-in w-full max-w-xl overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            setOpen(false);
          }
        }}
      >
        <Command.Input
          autoFocus
          value={search}
          onValueChange={setSearch}
          placeholder={t("palette.placeholder")}
          className="h-12 w-full border-b border-line bg-transparent px-4 text-sm outline-none placeholder:text-muted"
        />
        <Command.List className="max-h-[50vh] overflow-y-auto p-2">
          <Command.Empty className="px-3 py-6 text-center text-sm text-muted">{t("palette.empty")}</Command.Empty>
          <Command.Group heading={t("palette.groupNav")} className="text-xs text-muted [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5">
            {[...MAIN_PAGES, ...BOTTOM_PAGES].map((p) => item(NAV_ACTION[p.id], p.icon, t(`nav.${p.id}`), [p.id]))}
          </Command.Group>
          <Command.Group heading={t("palette.groupActions")} className="text-xs text-muted [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5">
            {ACTIONS.map((a) => item(a.id, a.icon, t(a.label)))}
          </Command.Group>
          <Command.Group heading={t("palette.groupApp")} className="text-xs text-muted [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5">
            {APP_ACTIONS.map((a) => item(a.id, a.icon, t(a.label)))}
          </Command.Group>
          {/* Languages only once something is typed: eleven rows would bury
              the rest. Found by their own name, their English name or the
              word "language" in the current one. */}
          {search.trim() && (
            <Command.Group heading={t("settings.language")} className="text-xs text-muted [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5">
              {LANGUAGES.map((l) => (
                <Command.Item
                  key={l.code}
                  value={`language-${l.code} ${l.name}`}
                  keywords={[l.english, "language", t("settings.language")]}
                  onSelect={() => {
                    setOpen(false);
                    void useApp.getState().updateSettings({ language: l.code });
                  }}
                  className="flex h-10 cursor-pointer items-center gap-3 rounded-lg px-3 text-sm text-fg data-[selected=true]:bg-accent/15 data-[selected=true]:text-accent"
                >
                  <Languages size={16} className="shrink-0 opacity-80" />
                  <span lang={l.locale} className="flex-1 truncate">
                    {l.name}
                  </span>
                  {l.code === language && <Check size={14} className="shrink-0" />}
                </Command.Item>
              ))}
            </Command.Group>
          )}
        </Command.List>
      </Command>
    </div>
  );
}
