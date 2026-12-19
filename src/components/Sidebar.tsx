import {
  Blocks,
  Bot,
  Building2,
  Cookie,
  Globe,
  Keyboard,
  type LucideIcon,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  Settings,
  Network,
  Users,
} from "lucide-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { SyncIcon } from "@/components/sync/SyncSettings";
import { useSync, wireSync } from "@/lib/sync";
import { type PageId, useApp } from "@/lib/store";
import { cx } from "./ui";

export const MAIN_PAGES: { id: PageId; icon: LucideIcon }[] = [
  { id: "profiles", icon: Users },
  { id: "proxies", icon: Network },
  { id: "extensions", icon: Blocks },
  { id: "cookies", icon: Cookie },
  { id: "automation", icon: Bot },
  { id: "browsers", icon: Globe },
  { id: "teams", icon: Building2 },
];

export const BOTTOM_PAGES: { id: PageId; icon: LucideIcon }[] = [
  { id: "logs", icon: ScrollText },
  { id: "shortcuts", icon: Keyboard },
  { id: "settings", icon: Settings },
];

function NavItem({ id, icon: Icon, collapsed }: { id: PageId; icon: LucideIcon; collapsed: boolean }) {
  const { t } = useTranslation();
  const active = useApp((s) => s.page === id);
  const navigate = useApp((s) => s.navigate);
  const label = t(`nav.${id}`);
  return (
    <button
      type="button"
      onClick={() => navigate(id)}
      title={collapsed ? label : undefined}
      aria-current={active ? "page" : undefined}
      className={cx(
        "flex h-9 w-full items-center gap-3 rounded-lg px-2.5 text-sm transition-colors",
        active ? "bg-accent/15 font-medium text-accent" : "text-muted hover:bg-panel-2 hover:text-fg",
        collapsed && "justify-center px-0",
      )}
    >
      <Icon size={18} className="shrink-0" />
      {!collapsed && <span className="truncate">{label}</span>}
    </button>
  );
}

/** Sync state at a glance; opens Settings → Sync. */
function SyncStatus({ collapsed }: { collapsed: boolean }) {
  const { t } = useTranslation();
  const status = useSync((s) => s.status);
  const navigate = useApp((s) => s.navigate);
  useEffect(() => wireSync(), []);
  if (!status?.account && status?.state !== "signed_out") return null;
  const state = status.state;
  const label = t(`sync.state.${state}`);
  const conflicts = status.conflicts > 0 ? ` · ${t("sync.conflicts.short", { count: status.conflicts })}` : "";
  return (
    <button
      type="button"
      onClick={() => navigate("settings", "sync")}
      title={`${t("settings.sections.sync")}: ${label}${conflicts}`}
      className={cx(
        "flex h-8 w-full items-center gap-3 rounded-lg px-2.5 text-xs text-muted hover:bg-panel-2 hover:text-fg",
        collapsed && "justify-center px-0",
      )}
    >
      <span className="relative shrink-0">
        <SyncIcon state={state} size={16} />
        {status.conflicts > 0 && <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-warning" />}
      </span>
      {!collapsed && <span className="truncate">{label}</span>}
    </button>
  );
}

export function Sidebar() {
  const { t } = useTranslation();
  const collapsed = useApp((s) => s.settings?.sidebarCollapsed ?? false);
  const updateSettings = useApp((s) => s.updateSettings);
  const version = useApp((s) => s.info?.version);
  return (
    <nav className={cx("flex shrink-0 flex-col border-r border-line bg-panel p-2 transition-[width]", collapsed ? "w-14" : "w-52")}>
      <div className="flex flex-col gap-0.5">
        {MAIN_PAGES.map((p) => (
          <NavItem key={p.id} {...p} collapsed={collapsed} />
        ))}
      </div>
      <div className="mt-auto flex flex-col gap-0.5">
        <SyncStatus collapsed={collapsed} />
        {BOTTOM_PAGES.map((p) => (
          <NavItem key={p.id} {...p} collapsed={collapsed} />
        ))}
        <div className={cx("mt-1 flex items-center border-t border-line pt-2", collapsed ? "justify-center" : "justify-between pl-2.5")}>
          {!collapsed && <span className="text-[11px] text-muted">v{version}</span>}
          <button
            type="button"
            onClick={() => void updateSettings({ sidebarCollapsed: !collapsed })}
            aria-label={collapsed ? t("nav.expand") : t("nav.collapse")}
            title={collapsed ? t("nav.expand") : t("nav.collapse")}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted hover:bg-panel-2 hover:text-fg"
          >
            {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
        </div>
      </div>
    </nav>
  );
}
