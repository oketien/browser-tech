/**
 * The profile list: groups on the left, a table that sorts, filters,
 * searches, hides and moves columns, selects many and drags, and the
 * details panel on the right.
 */
import {
  ArrowDownUp,
  Building2,
  Check,
  ChevronDown,
  Cloud,
  CloudOff,
  Columns3,
  Blocks,
  Code2,
  Cookie,
  Copy,
  Dices,
  Download,
  Filter,
  FolderInput,
  FolderPlus,
  GripVertical,
  Inbox,
  KeyRound,
  Laptop,
  Globe,
  Layers,
  LayoutGrid,
  Network,
  Library,
  Lock,
  LockOpen,
  MoreHorizontal,
  Pencil,
  Pin,
  Play,
  Plus,
  RotateCcw,
  Search,
  Shuffle,
  Square,
  StickyNote,
  Tag,
  Trash2,
  Upload,
  Users,
  Zap,
  X,
  MonitorPlay,
  Share2,
} from "lucide-react";
import {
  type DragEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { askConfirm, askText } from "@/components/Prompt";
import { HandoffBadge } from "@/components/automation/Handoff";
import { notesPlainText } from "@/components/profiles/RichText";
import { ProfileDetails } from "@/components/profiles/ProfileDetails";
import { newGroup, ProfileDialogs } from "@/components/profiles/ProfileDialogs";
import {
  Badge,
  Button,
  Checkbox,
  ContextMenu,
  EmptyState,
  IconButton,
  type MenuItem,
  MenuButton,
  cx,
} from "@/components/ui";
import i18n from "@/lib/i18n";
import { localeOf } from "@/lib/languages";
import type { EngineId } from "@/lib/ipc";
import {
  ALL_COLUMNS,
  type ColumnId,
  EMPTY_FILTERS,
  errorText,
  type Filters,
  formatDateTime,
  inScope,
  matches,
  type Profile,
  profilesApi,
  type RunState,
  proxyLabel,
  restoreProfiles,
  saveTablePrefs,
  type Scope,
  type SortKey,
  sortProfiles,
  type TargetOs,
  tablePrefs,
  trashProfiles,
  useProfiles,
  withUnlock,
  openProfiles,
  closeProfiles,
  killProfile,
  arrangeWindows,
} from "@/lib/profiles";
import { useLive } from "@/lib/live";
import { syncApi, teamCanEdit, teamCanFile, type TeamInfo, useSync } from "@/lib/sync";
import { useApp } from "@/lib/store";

const EMPTY_TEAMS: TeamInfo[] = [];
const ROW_H = 44;
const HEADER_H = 34;
const DRAG_TYPE = "application/x-camou-profiles";
const GROUP_DRAG = "application/x-camou-group";
const COLUMN_DRAG = "application/x-camou-column";

const COLUMN_WIDTH: Record<ColumnId, string> = {
  name: "minmax(200px,2fr)",
  engine: "130px",
  os: "90px",
  group: "minmax(110px,1fr)",
  status: "120px",
  tags: "minmax(120px,1.2fr)",
  proxy: "minmax(140px,1.2fr)",
  fingerprint: "minmax(160px,1.4fr)",
  notes: "minmax(140px,1.4fr)",
  lastOpenedAt: "120px",
  createdAt: "120px",
  openCount: "80px",
};

const SORT_FOR_COLUMN: Partial<Record<ColumnId, SortKey>> = {
  name: "name",
  engine: "engine",
  group: "group",
  status: "status",
  lastOpenedAt: "lastOpenedAt",
  createdAt: "createdAt",
  openCount: "openCount",
};

const OS_LABEL: Record<string, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
};

function toast(kind: "success" | "error" | "info", message: string) {
  useApp.getState().toast(kind, message);
}

/** Put profiles in a group of a place: this account's own (team null) or a
 *  team. Those already in that place only change group; the others move
 *  between spaces, which the sync checks against the team role. */
async function placeProfiles(ids: string[], team: string | null, groupId: string | null) {
  const t = (k: string, o: Record<string, unknown> = {}) => i18n.t(k, o) as string;
  const all = useProfiles.getState().profiles;
  const list = ids.map((id) => all[id]).filter(Boolean);
  const same = list.filter((p) => (p.team ?? null) === team).map((p) => p.id);
  const moving = list.filter((p) => (p.team ?? null) !== team);
  try {
    if (moving.length) {
      const teamName = useSync.getState().status?.teams.find((x) => x.id === team)?.name ?? "";
      const ok = team
        ? await askConfirm(t("teams.move.inConfirm", { count: moving.length, team: teamName }), t("teams.move.inBody"))
        : await askConfirm(t("teams.move.outConfirm", { count: moving.length }), t("teams.move.outBody"), { danger: true });
      if (!ok) return;
      const r = await syncApi.moveProfiles(moving.map((p) => p.id), team, groupId);
      if (r.skipped.length) toast("error", t("teams.move.skipped", { count: r.skipped.length }));
      if (r.moved.length) toast("success", t("profiles.toast.moved", { count: r.moved.length }));
    }
    if (same.length) {
      const r = await profilesApi.bulkUpdate(same, { set: { groupId } });
      toast("success", t("profiles.toast.moved", { count: r.updated.length }));
    }
  } catch (e) {
    toast("error", errorText(e));
  }
}

/** Where a team member may put profiles: (folder id or "" for none, label). */
function teamPlaces(team: TeamInfo, groups: { id: string; name: string; team?: string | null }[]): { id: string; name: string }[] {
  const t = (k: string) => i18n.t(k) as string;
  const out: { id: string; name: string }[] = [];
  if (teamCanFile(team, "")) out.push({ id: "", name: t("teams.folders.none") });
  for (const g of groups) if (g.team === team.id && teamCanFile(team, g.id)) out.push({ id: g.id, name: g.name });
  return out;
}

function relative(iso: string | null, lang: string): string {
  if (!iso) return "—";
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  const rtf = new Intl.RelativeTimeFormat(localeOf(lang), {
    numeric: "auto",
  });
  if (diff < 60) return rtf.format(-Math.round(diff), "second");
  if (diff < 3600) return rtf.format(-Math.round(diff / 60), "minute");
  if (diff < 86400) return rtf.format(-Math.round(diff / 3600), "hour");
  if (diff < 86400 * 30) return rtf.format(-Math.round(diff / 86400), "day");
  return new Date(iso).toLocaleDateString(localeOf(lang));
}

/* ------------------------------------------------------------ groups panel */

function ScopeButton({
  active,
  icon,
  label,
  count,
  color,
  onClick,
  onDrop,
  onContextMenu,
  draggableGroup,
  onGroupDrop,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  count: number;
  color?: string;
  onClick: () => void;
  onDrop?: (ids: string[]) => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  draggableGroup?: string;
  onGroupDrop?: (draggedId: string) => void;
}) {
  const [over, setOver] = useState(false);
  return (
    <button
      type="button"
      onClick={onClick}
      onContextMenu={onContextMenu}
      draggable={!!draggableGroup}
      onDragStart={(e) => {
        if (draggableGroup) e.dataTransfer.setData(GROUP_DRAG, draggableGroup);
      }}
      onDragOver={(e) => {
        const types = e.dataTransfer.types;
        if (
          (onDrop && types.includes(DRAG_TYPE)) ||
          (onGroupDrop && types.includes(GROUP_DRAG))
        ) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const ids = e.dataTransfer.getData(DRAG_TYPE);
        const group = e.dataTransfer.getData(GROUP_DRAG);
        if (ids && onDrop) onDrop(JSON.parse(ids) as string[]);
        else if (group && onGroupDrop && group !== draggableGroup)
          onGroupDrop(group);
      }}
      className={cx(
        "flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm transition-colors",
        active
          ? "bg-panel-2 font-medium text-fg"
          : "text-muted hover:bg-panel-2/60 hover:text-fg",
        over && "ring-2 ring-accent",
      )}
    >
      {color ? (
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: color }}
        />
      ) : (
        <span className="flex w-4 shrink-0 justify-center">{icon}</span>
      )}
      <span className="flex-1 truncate">{label}</span>
      <span className="text-xs tabular-nums opacity-70">{count}</span>
    </button>
  );
}

function GroupsPanel() {
  const { t } = useTranslation();
  const profiles = useProfiles((s) => s.profiles);
  const library = useProfiles((s) => s.library);
  const scope = useProfiles((s) => s.scope);
  const setScope = useProfiles((s) => s.setScope);
  const openDialog = useProfiles((s) => s.openDialog);
  const [menu, setMenu] = useState<{
    at: { x: number; y: number };
    id: string;
  } | null>(null);

  const counts = useMemo(() => {
    const c = {
      all: 0,
      ungrouped: 0,
      trash: 0,
      pinned: 0,
      groups: {} as Record<string, number>,
      teams: {} as Record<string, number>,
    };
    for (const p of Object.values(profiles)) {
      if (p.deletedAt) {
        c.trash++;
        continue;
      }
      c.all++;
      if (p.pinned) c.pinned++;
      if (p.team) c.teams[p.team] = (c.teams[p.team] ?? 0) + 1;
      if (p.groupId) c.groups[p.groupId] = (c.groups[p.groupId] ?? 0) + 1;
      else if (!p.team) c.ungrouped++;
    }
    return c;
  }, [profiles]);
  const teams = useSync((s) => s.status?.teams ?? EMPTY_TEAMS);
  const ownGroups = library.groups.filter((g) => !g.team);

  const moveTo = (ids: string[], groupId: string | null, team: string | null = null) => void placeProfiles(ids, team, groupId);

  const is = (s: Scope) => JSON.stringify(s) === JSON.stringify(scope);
  const group = menu ? library.groups.find((g) => g.id === menu.id) : null;

  return (
    <div className="flex w-56 shrink-0 flex-col border-r border-line">
      <div className="flex flex-col gap-0.5 p-2">
        <ScopeButton
          active={is({ kind: "all" })}
          icon={<Users size={14} />}
          label={t("profiles.scope.all")}
          count={counts.all}
          onClick={() => setScope({ kind: "all" })}
        />
        {counts.pinned > 0 && (
          <ScopeButton
            active={is({ kind: "pinned" })}
            icon={<Pin size={14} />}
            label={t("profiles.scope.pinned")}
            count={counts.pinned}
            onClick={() => setScope({ kind: "pinned" })}
          />
        )}
        <ScopeButton
          active={is({ kind: "ungrouped" })}
          icon={<Inbox size={14} />}
          label={t("profiles.scope.ungrouped")}
          count={counts.ungrouped}
          onClick={() => setScope({ kind: "ungrouped" })}
          onDrop={(ids) => moveTo(ids, null)}
        />
      </div>
      <div className="flex items-center justify-between px-4 pt-2 pb-1">
        <span className="text-[11px] font-semibold tracking-wide text-muted uppercase">
          {t("profiles.library.groups")}
        </span>
        <IconButton
          label={t("profiles.groups.add")}
          className="h-6 w-6"
          onClick={async () => {
            const id = await newGroup();
            if (id) setScope({ kind: "group", id });
          }}
        >
          <FolderPlus size={14} />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {ownGroups.length === 0 && (
          <p className="px-2.5 py-1 text-xs text-muted">
            {t("profiles.groups.none")}
          </p>
        )}
        {ownGroups.map((g) => (
          <ScopeButton
            key={g.id}
            active={is({ kind: "group", id: g.id })}
            icon={null}
            color={g.color}
            label={g.name}
            count={counts.groups[g.id] ?? 0}
            onClick={() => setScope({ kind: "group", id: g.id })}
            onDrop={(ids) => moveTo(ids, g.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ at: { x: e.clientX, y: e.clientY }, id: g.id });
            }}
            draggableGroup={g.id}
            onGroupDrop={(dragged) => {
              const ids = library.groups
                .map((x) => x.id)
                .filter((x) => x !== dragged);
              ids.splice(ids.indexOf(g.id), 0, dragged);
              void profilesApi.reorderGroups(ids);
            }}
          />
        ))}
        {teams.length > 0 && (
          <div className="px-2 pt-3 pb-1 text-[11px] font-semibold tracking-wide text-muted uppercase">
            {t("nav.teams")}
          </div>
        )}
        {teams.map((tm) => (
          <div key={tm.id}>
            <ScopeButton
              active={is({ kind: "team", id: tm.id })}
              icon={<Building2 size={14} />}
              label={tm.name}
              count={counts.teams[tm.id] ?? 0}
              onClick={() => setScope({ kind: "team", id: tm.id })}
              onDrop={teamCanFile(tm, "") ? (ids) => moveTo(ids, null, tm.id) : undefined}
            />
            <div className="ml-3 border-l border-line pl-1">
              {library.groups
                .filter((g) => g.team === tm.id)
                .map((g) => (
                  <ScopeButton
                    key={g.id}
                    active={is({ kind: "group", id: g.id })}
                    icon={null}
                    color={g.color}
                    label={g.name}
                    count={counts.groups[g.id] ?? 0}
                    onClick={() => setScope({ kind: "group", id: g.id })}
                    onDrop={teamCanFile(tm, g.id) ? (ids) => moveTo(ids, g.id, tm.id) : undefined}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ at: { x: e.clientX, y: e.clientY }, id: g.id });
                    }}
                  />
                ))}
            </div>
          </div>
        ))}
      </div>
      <div className="border-t border-line p-2">
        <ScopeButton
          active={is({ kind: "trash" })}
          icon={<Trash2 size={14} />}
          label={t("profiles.scope.trash")}
          count={counts.trash}
          onClick={() => setScope({ kind: "trash" })}
          onDrop={(ids) => trashProfiles(ids)}
        />
        <button
          type="button"
          onClick={() => openDialog({ kind: "library", tab: "groups" })}
          className="mt-1 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-sm text-muted hover:bg-panel-2 hover:text-fg"
        >
          <Library size={14} /> {t("profiles.library.manage")}
        </button>
      </div>
      {menu && group && (
        <ContextMenu
          at={menu.at}
          onClose={() => setMenu(null)}
          items={(group.team && !teams.find((x) => x.id === group.team && (x.role === "owner" || x.role === "admin"))
            ? []
            : [
            {
              label: t("profiles.actions.rename"),
              icon: <Pencil size={13} />,
              onSelect: async () => {
                const name = await askText(t("profiles.actions.rename"), {
                  initial: group.name,
                });
                if (name) await profilesApi.saveGroup({ id: group.id, name });
              },
            },
            {
              label: t("profiles.groups.colorAndName"),
              icon: <Layers size={13} />,
              onSelect: () => openDialog({ kind: "library", tab: "groups" }),
            },
            {
              label: t("profiles.bookmarks.menu"),
              icon: <StickyNote size={13} />,
              onSelect: () =>
                openDialog({ kind: "bookmarks", groupId: group.id }),
            },
            {
              label: t("extensions.groupMenu"),
              icon: <Blocks size={13} />,
              onSelect: () => openDialog({ kind: "groupExtensions", groupId: group.id }),
            },
            {
              // The launch guard lets this group's profiles open without a proxy.
              label: t("profiles.guard.groupAllowDirect"),
              icon: group.allowDirect ? <Check size={13} /> : <Globe size={13} />,
              hint: group.allowDirect ? t("common.on") : undefined,
              onSelect: () =>
                void profilesApi
                  .saveGroup({ id: group.id, name: group.name, allowDirect: !group.allowDirect })
                  .catch((e) => useApp.getState().toast("error", errorText(e))),
            },
            { separator: true },
            {
              label: t("profiles.groups.delete"),
              icon: <Trash2 size={13} />,
              danger: true,
              onSelect: () => openDialog({ kind: "deleteGroup", id: group.id }),
            },
          ]).filter((it) => !group.team || !("label" in it) || it.label !== t("extensions.groupMenu"))}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------ toolbar */

function FilterMenu() {
  const { t } = useTranslation();
  const filters = useProfiles((s) => s.filters);
  const setFilters = useProfiles((s) => s.setFilters);
  const library = useProfiles((s) => s.library);
  const active =
    filters.engines.length +
    filters.oses.length +
    filters.statuses.length +
    filters.tags.length +
    (filters.proxy !== "any" ? 1 : 0) +
    (filters.locked !== "any" ? 1 : 0);
  const toggle = <K extends "engines" | "oses" | "statuses" | "tags">(
    key: K,
    v: Filters[K][number],
  ) => {
    const list = filters[key] as string[];
    setFilters({
      [key]: list.includes(v as string)
        ? list.filter((x) => x !== v)
        : [...list, v],
    } as Partial<Filters>);
  };
  const check = (on: boolean) => (on ? <Check size={13} /> : null);
  const items: MenuItem[] = [
    {
      label: t("profiles.form.engine"),
      items: (["camouwolf", "camoucat"] as EngineId[]).map((e) => ({
        label: e === "camouwolf" ? "Camouwolf" : "Camoucat",
        icon: check(filters.engines.includes(e)),
        onSelect: () => toggle("engines", e),
      })),
    },
    {
      label: t("profiles.form.os"),
      items: (["windows", "macos", "linux"] as TargetOs[]).map((o) => ({
        label: OS_LABEL[o],
        icon: check(filters.oses.includes(o)),
        onSelect: () => toggle("oses", o),
      })),
    },
    {
      label: t("profiles.form.status"),
      items: library.statuses.length
        ? library.statuses.map((s) => ({
            label: s.name,
            icon: check(filters.statuses.includes(s.id)),
            onSelect: () => toggle("statuses", s.id),
          }))
        : [{ label: t("profiles.filters.none"), disabled: true }],
    },
    {
      label: t("profiles.form.tags"),
      items: library.tags.length
        ? library.tags.map((tg) => ({
            label: tg.name,
            icon: check(filters.tags.includes(tg.name)),
            onSelect: () => toggle("tags", tg.name),
          }))
        : [{ label: t("profiles.filters.none"), disabled: true }],
    },
    {
      label: t("profiles.form.tabs.proxy"),
      items: (["any", "with", "without"] as const).map((v) => ({
        label: t(`profiles.filters.proxy.${v}`),
        icon: check(filters.proxy === v),
        onSelect: () => setFilters({ proxy: v }),
      })),
    },
    {
      label: t("profiles.filters.password"),
      items: (["any", "locked", "unlocked"] as const).map((v) => ({
        label: t(`profiles.filters.locked.${v}`),
        icon: check(filters.locked === v),
        onSelect: () => setFilters({ locked: v }),
      })),
    },
    { separator: true },
    {
      label: t("profiles.filters.clear"),
      icon: <X size={13} />,
      disabled: active === 0,
      onSelect: () => setFilters(EMPTY_FILTERS),
    },
  ];
  return (
    <MenuButton
      items={items}
      label={t("profiles.filters.title")}
      className={cx(
        "inline-flex h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-sm hover:bg-panel-2",
        active > 0 && "border-accent text-accent",
      )}
    >
      <Filter size={14} /> {t("profiles.filters.title")}
      {active > 0 && (
        <span className="rounded-full bg-accent px-1.5 text-[10px] text-white">
          {active}
        </span>
      )}
    </MenuButton>
  );
}

function ViewMenu({ prefs }: { prefs: ReturnType<typeof tablePrefs> }) {
  const { t } = useTranslation();
  const sorts: SortKey[] = [
    "manual",
    "name",
    "createdAt",
    "updatedAt",
    "lastOpenedAt",
    "openCount",
    "engine",
    "status",
    "group",
  ];
  const items: MenuItem[] = [
    {
      label: t("profiles.view.sort"),
      icon: <ArrowDownUp size={13} />,
      items: [
        ...sorts.map((k) => ({
          label: t(`profiles.sort.${k}`),
          icon: prefs.sort === k ? <Check size={13} /> : null,
          onSelect: () => saveTablePrefs({ sort: k }),
        })),
        { separator: true },
        {
          label: t("profiles.view.descending"),
          icon: prefs.desc ? <Check size={13} /> : null,
          onSelect: () => saveTablePrefs({ desc: !prefs.desc }),
        },
      ],
    },
    {
      label: t("profiles.view.columns"),
      icon: <Columns3 size={13} />,
      items: [
        ...ALL_COLUMNS.filter((c) => c !== "name").map((c) => ({
          label: t(`profiles.columns.${c}`),
          icon: prefs.columns.includes(c) ? <Check size={13} /> : null,
          onSelect: () =>
            saveTablePrefs({
              columns: prefs.columns.includes(c)
                ? prefs.columns.filter((x) => x !== c)
                : [...prefs.columns, c],
            }),
        })),
        { separator: true },
        {
          label: t("profiles.view.resetColumns"),
          onSelect: () =>
            saveTablePrefs({
              columns: undefined as never,
              sort: "manual",
              desc: false,
            }),
        },
      ],
    },
  ];
  return (
    <MenuButton
      items={items}
      label={t("profiles.view.title")}
      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-sm hover:bg-panel-2"
    >
      <Columns3 size={14} /> {t("profiles.view.title")}
    </MenuButton>
  );
}

/* ------------------------------------------------------------ menu for rows */

/** Sync entries: keep on this device only, or take over from a device that
 *  left the profile open. */
function syncMenu(ids: string[]): MenuItem[] {
  const t = (k: string, o: Record<string, unknown> = {}) => i18n.t(k, o) as string;
  const { status, locks } = useSync.getState();
  if (!status?.account || !status.config.profiles) return [];
  const skipped = ids.filter((id) => status.config.skipProfiles.includes(id));
  const items: MenuItem[] = [
    skipped.length === ids.length
      ? {
          label: t("sync.profile.sync"),
          icon: <Cloud size={13} />,
          onSelect: () => void syncApi.skipProfiles(ids, false).catch((e) => useApp.getState().toast("error", errorText(e))),
        }
      : {
          label: t("sync.profile.skip"),
          icon: <CloudOff size={13} />,
          onSelect: () => void syncApi.skipProfiles(ids, true).catch((e) => useApp.getState().toast("error", errorText(e))),
        },
  ];
  const held = ids.length === 1 ? locks[ids[0]] : undefined;
  if (held)
    items.push({
      label: t("sync.profile.takeOver"),
      icon: <LockOpen size={13} />,
      onSelect: async () => {
        if (!(await askConfirm(t("sync.profile.takeOverConfirm", { device: held.deviceName }), t("sync.profile.takeOverBody"), { danger: true }))) return;
        try {
          await syncApi.forceUnlock(ids[0]);
        } catch (e) {
          useApp.getState().toast("error", errorText(e));
        }
      },
    });
  return items;
}

/** Shown on a row of a team's profile. */
function TeamBadge({ team }: { team?: string | null }) {
  const name = useSync((s) => (team ? (s.status?.teams.find((x) => x.id === team)?.name ?? "") : null));
  if (name === null) return null;
  return (
    <span className="inline-flex min-w-0 max-w-28 items-center gap-1 rounded-md bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent" title={name || "Team"}>
      <Building2 size={10} className="shrink-0" /> <span className="truncate">{name || "Team"}</span>
    </span>
  );
}

/** Shown on a row when the profile is open on another device. */
function RemoteLockBadge({ id }: { id: string }) {
  const { t } = useTranslation();
  const lock = useSync((s) => s.locks[id]);
  if (!lock) return null;
  return (
    <span
      className="inline-flex min-w-0 max-w-32 items-center gap-1 rounded-md bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning"
      title={t("sync.profile.openOn", { device: lock.deviceName, user: lock.userName, at: formatDateTime(lock.since) })}
    >
      <Laptop size={10} className="shrink-0" /> <span className="truncate">{lock.deviceName}</span>
    </span>
  );
}

function rowMenu(ids: string[]): MenuItem[] {
  const t = (k: string, o: Record<string, unknown> = {}) =>
    i18n.t(k, o) as string;
  const st = useProfiles.getState();
  const list = ids.map((id) => st.profiles[id]).filter(Boolean);
  if (!list.length) return [];
  const one = list.length === 1 ? list[0] : null;
  const inTrash = list.every((p) => p.deletedAt);
  const open = st.openDialog;
  if (inTrash) {
    return [
      {
        label: t("profiles.actions.restore"),
        icon: <RotateCcw size={13} />,
        onSelect: () => restoreProfiles(ids),
      },
      { separator: true },
      {
        label: t("profiles.actions.deleteForever"),
        icon: <Trash2 size={13} />,
        danger: true,
        onSelect: () => open({ kind: "confirmDelete", ids }),
      },
    ];
  }
  const setGroup = (groupId: string | null) => placeProfiles(ids, null, groupId);
  const syncStatus = useSync.getState().status;
  const teams = syncStatus?.teams ?? [];
  // A viewer (or a member outside their folders) only opens a team's profiles.
  const readOnly = list.some((p) => !teamCanEdit(syncStatus, p.team, p.groupId));
  const items: MenuItem[] = [];
  const closed = list.filter((p) => !p.run);
  const running = list.filter((p) => p.run);
  if (closed.length)
    items.push({
      label: one ? t("profiles.run.open") : t("profiles.run.openCount", { count: closed.length }),
      icon: <Play size={13} />,
      hint: "Ctrl+Enter",
      onSelect: () => void openProfiles(closed.map((p) => p.id)),
    });
  if (running.length) {
    items.push({
      label: one ? t("profiles.run.close") : t("profiles.run.closeCount", { count: running.length }),
      icon: <Square size={13} />,
      onSelect: () => void closeProfiles(running.map((p) => p.id)),
    });
    const live = running.filter((p) => p.run?.state === "running" || p.run?.state === "unresponsive");
    if (one && live.length)
      items.push(
        {
          label: t("live.watch"),
          icon: <MonitorPlay size={13} />,
          onSelect: () => void useLive.getState().watch(one.id, one.name),
        },
        {
          label: t("live.share.menu"),
          icon: <Share2 size={13} />,
          onSelect: () => useLive.setState({ shareFor: one.id }),
        },
      );
    items.push({
      label: t("live.mirror.menu"),
      icon: <Copy size={13} />,
      onSelect: () => useLive.setState({ mirrorOpen: true, mirrorPick: live.map((p) => p.id) }),
    });
    if (one)
      items.push(
        {
          label: t("profiles.run.openUrl"),
          onSelect: async () => {
            const url = await askText(t("profiles.run.openUrl"), { initial: "https://" });
            if (url && url.trim() !== "https://")
              await profilesApi.control(one.id, "openUrl", { url: url.trim() }).catch((e) => toast("error", errorText(e)));
          },
        },
        {
          label: t("profiles.run.kill"),
          icon: <Zap size={13} />,
          danger: true,
          onSelect: () => void killProfile(one.id),
        },
      );
  }
  items.push({ separator: true });
  if (one) {
    items.push(
      {
        label: t("profiles.actions.edit"),
        icon: <Pencil size={13} />,
        hint: "Enter",
        onSelect: () =>
          one.sealed
            ? open({
                kind: "unlock",
                id: one.id,
                then: () => open({ kind: "edit", id: one.id }),
              })
            : open({ kind: "edit", id: one.id }),
      },
      {
        label: t("profiles.actions.rename"),
        hint: "F2",
        onSelect: async () => {
          const name = await askText(t("profiles.actions.rename"), {
            initial: one.name,
          });
          if (name && name.trim() !== one.name)
            await withUnlock(one.id, () =>
              profilesApi.update(one.id, { name: name.trim() }),
            );
        },
      },
      {
        label: t("cookies.menu"),
        icon: <Cookie size={13} />,
        disabled: one.sealed,
        onSelect: () => useApp.getState().navigate("cookies", one.id),
      },
      {
        label: t("profiles.actions.clone"),
        icon: <Copy size={13} />,
        onSelect: () =>
          one.sealed
            ? open({
                kind: "unlock",
                id: one.id,
                then: () => open({ kind: "clone", id: one.id }),
              })
            : open({ kind: "clone", id: one.id }),
      },
    );
  } else {
    items.push({
      label: t("profiles.actions.bulkEdit", { count: list.length }),
      icon: <Pencil size={13} />,
      onSelect: () => open({ kind: "bulkEdit", ids }),
    });
  }
  items.push(
    {
      label: t("extensions.menu"),
      icon: <Blocks size={13} />,
      onSelect: () => open({ kind: "assignExtensions", ids }),
    },
    ...(list.length === 1
      ? [
          {
            label: t("automation.connect.menu"),
            icon: <Code2 size={13} />,
            onSelect: () => open({ kind: "connectCode", id: ids[0] }),
          },
        ]
      : []),
    {
      label: t("profiles.actions.moveTo"),
      icon: <FolderInput size={13} />,
      items: [
        ...(teams.length ? [{ label: t("teams.move.own"), disabled: true }] : []),
        {
          label: t("profiles.scope.ungrouped"),
          onSelect: () => setGroup(null),
        },
        ...st.library.groups.filter((g) => !g.team).map((g) => ({
          label: g.name,
          icon: (
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: g.color }}
            />
          ),
          onSelect: () => setGroup(g.id),
        })),
        { separator: true },
        {
          label: t("profiles.groups.add"),
          icon: <FolderPlus size={13} />,
          onSelect: async () => {
            const id = await newGroup();
            if (id) await setGroup(id);
          },
        },
        ...teams.flatMap((tm): MenuItem[] => {
          const places = teamPlaces(tm, st.library.groups);
          if (!places.length) return [];
          const color = (id: string) => st.library.groups.find((g) => g.id === id)?.color;
          return [
            { separator: true },
            { label: tm.name, icon: <Building2 size={13} />, disabled: true },
            ...places.map((pl) => ({
              label: pl.name,
              icon: pl.id ? <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color(pl.id) }} /> : undefined,
              onSelect: () => void placeProfiles(ids, tm.id, pl.id || null),
            })),
          ];
        }),
      ],
    },
    {
      label: t("profiles.actions.setStatus"),
      icon: <Tag size={13} />,
      items: [
        {
          label: t("profiles.form.noStatus"),
          onSelect: () =>
            void profilesApi.bulkUpdate(ids, { set: { statusId: null } }),
        },
        ...st.library.statuses.map((s) => ({
          label: s.name,
          icon: (
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: s.color }}
            />
          ),
          onSelect: () =>
            void profilesApi.bulkUpdate(ids, { set: { statusId: s.id } }),
        })),
      ],
    },
    {
      label: t("profiles.actions.addTag"),
      icon: <Tag size={13} />,
      items: [
        ...st.library.tags
          .slice(0, 30)
          .map((tg) => ({
            label: tg.name,
            onSelect: () =>
              void profilesApi.bulkUpdate(ids, { set: {}, tagsAdd: [tg.name] }),
          })),
        {
          label: t("profiles.actions.newTag"),
          icon: <Plus size={13} />,
          onSelect: async () => {
            const name = await askText(t("profiles.actions.newTag"));
            if (name)
              await profilesApi.bulkUpdate(ids, { set: {}, tagsAdd: [name] });
          },
        },
      ],
    },
    {
      label: list.every((p) => p.pinned)
        ? t("profiles.actions.unpin")
        : t("profiles.actions.pin"),
      icon: <Pin size={13} />,
      onSelect: () =>
        void profilesApi.bulkUpdate(ids, {
          set: { pinned: !list.every((p) => p.pinned) },
        }),
    },
    { separator: true },
    {
      label: t("profiles.actions.regenerate"),
      icon: <Dices size={13} />,
      onSelect: async () => {
        if (
          !(await askConfirm(
            t("profiles.actions.regenerate"),
            t("profiles.regenerateConfirm", { count: ids.length }),
          ))
        )
          return;
        try {
          const r = await profilesApi.regenerate(ids);
          toast(
            "success",
            t("profiles.toast.regenerated", { count: r.updated.length }),
          );
          if (r.skipped.length)
            toast(
              "info",
              t("profiles.toast.skippedLocked", { count: r.skipped.length }),
            );
        } catch (e) {
          toast("error", String(e));
        }
      },
    },
    {
      label: t("profiles.actions.switchEngine"),
      icon: <Shuffle size={13} />,
      onSelect: () => open({ kind: "switchEngine", ids }),
    },
  );
  if (one) {
    items.push(
      one.sealed
        ? {
            label: t("profiles.password.unlock"),
            icon: <LockOpen size={13} />,
            onSelect: () => open({ kind: "unlock", id: one.id }),
          }
        : one.locked
          ? {
              label: t("profiles.actions.lockNow"),
              icon: <Lock size={13} />,
              onSelect: () => void profilesApi.lock([one.id]),
            }
          : {
              label: t("profiles.actions.setPassword"),
              icon: <KeyRound size={13} />,
              onSelect: () => open({ kind: "password", id: one.id }),
            },
    );
    if (one.locked && !one.sealed)
      items.push({
        label: t("profiles.actions.changePassword"),
        icon: <KeyRound size={13} />,
        onSelect: () => open({ kind: "password", id: one.id }),
      });
  }
  items.push(
    {
      label: t("profiles.actions.export"),
      icon: <Download size={13} />,
      onSelect: () => open({ kind: "export", ids }),
    },
    ...syncMenu(list.map((p) => p.id)),
    {
      label: t("profiles.actions.copyId"),
      icon: <Copy size={13} />,
      onSelect: () => {
        void navigator.clipboard.writeText(ids.join("\n"));
        toast("success", t("common.copied"));
      },
    },
    { separator: true },
    {
      label: t("profiles.actions.trash"),
      icon: <Trash2 size={13} />,
      danger: true,
      hint: "Del",
      onSelect: () => trashProfiles(ids),
    },
  );
  if (readOnly) {
    const allowed = new Set([
      t("profiles.run.open"),
      t("profiles.run.openCount", { count: closed.length }),
      t("profiles.run.close"),
      t("profiles.run.closeCount", { count: running.length }),
      t("profiles.run.openUrl"),
      t("profiles.run.kill"),
      t("profiles.actions.export"),
      t("profiles.actions.copyId"),
      t("sync.profile.takeOver"),
    ]);
    const kept = items.filter((i) => i.separator || (typeof i.label === "string" && allowed.has(i.label)));
    kept.push({ separator: true }, { label: t("teams.readOnly"), disabled: true });
    return kept.filter((i, n) => !(i.separator && (n === 0 || kept[n - 1]?.separator)));
  }
  return items;
}

/* ------------------------------------------------------------ cells */

function RunDot({ state }: { state: RunState }) {
  const { t } = useTranslation();
  return (
    <span
      className={cx(
        "h-2 w-2 shrink-0 rounded-full",
        state === "running" && "bg-success",
        (state === "starting" || state === "closing") && "animate-pulse bg-warning",
        state === "unresponsive" && "animate-pulse bg-danger",
      )}
      title={t(`profiles.run.state.${state}`)}
    />
  );
}

/** Open, or close, a profile from its row. */
function RunButton({ p }: { p: Profile }) {
  const { t } = useTranslation();
  const state = p.run?.state;
  if (!state) {
    return (
      <Button size="sm" onClick={() => void openProfiles([p.id])} disabled={p.busy} title={t("profiles.run.openHint")}>
        <Play size={12} className="fill-current" /> {t("profiles.run.open")}
      </Button>
    );
  }
  if (state === "starting" || state === "closing") {
    return (
      <Button size="sm" variant="ghost" disabled>
        {t(`profiles.run.state.${state}`)}
      </Button>
    );
  }
  if (state === "unresponsive") {
    return (
      <Button size="sm" variant="danger" onClick={() => void killProfile(p.id)}>
        <Zap size={12} /> {t("profiles.run.kill")}
      </Button>
    );
  }
  return (
    <Button size="sm" variant="ghost" onClick={() => void closeProfiles([p.id])}>
      <Square size={11} className="fill-current" /> {t("profiles.run.close")}
    </Button>
  );
}

function Cell({ col, p }: { col: ColumnId; p: Profile }) {
  const { t, i18n } = useTranslation();
  const library = useProfiles((s) => s.library);
  switch (col) {
    case "name":
      return (
        <div className="flex min-w-0 items-center gap-1.5">
          {p.pinned && (
            <Pin size={12} className="shrink-0 fill-current text-accent" />
          )}
          {p.locked &&
            (p.sealed ? (
              <Lock size={12} className="shrink-0 text-danger" />
            ) : (
              <LockOpen size={12} className="shrink-0 text-success" />
            ))}
          {p.run && <RunDot state={p.run.state} />}
          <span className="min-w-16 truncate font-medium">{p.name}</span>
          <TeamBadge team={p.team} />
          <RemoteLockBadge id={p.id} />
          <HandoffBadge id={p.id} />
          {p.ephemeral && <Badge color="#8b5cf6">RAM</Badge>}
          {p.notes && !p.sealed && (
            <StickyNote size={12} className="shrink-0 text-muted" />
          )}
          {p.busy && (
            <span
              className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-warning"
              title={t("profiles.badges.busy")}
            />
          )}
        </div>
      );
    case "engine":
      return (
        <div className="flex min-w-0 items-center gap-1">
          <Badge color={p.engine === "camouwolf" ? "#0ea5e9" : "#f97316"}>
            {p.engine === "camouwolf" ? "Wolf" : "Cat"}
          </Badge>
          <span className="truncate text-xs text-muted">
            {p.browserVersion ?? t("profiles.table.defaultVersion")}
          </span>
        </div>
      );
    case "os":
      return <span className="text-sm">{OS_LABEL[p.os] ?? p.os}</span>;
    case "group": {
      const g = library.groups.find((x) => x.id === p.groupId);
      return g ? (
        <span className="flex min-w-0 items-center gap-1.5 text-sm">
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: g.color }}
          />
          <span className="truncate">{g.name}</span>
        </span>
      ) : (
        <span className="text-muted">—</span>
      );
    }
    case "status": {
      const s = library.statuses.find((x) => x.id === p.statusId);
      return s ? (
        <Badge color={s.color}>{s.name}</Badge>
      ) : (
        <span className="text-muted">—</span>
      );
    }
    case "tags":
      return (
        <div className="flex min-w-0 gap-1 overflow-hidden">
          {p.tags.slice(0, 3).map((tag) => (
            <Badge
              key={tag}
              color={
                library.tags.find(
                  (x) => x.name.toLowerCase() === tag.toLowerCase(),
                )?.color
              }
            >
              {tag}
            </Badge>
          ))}
          {p.tags.length > 3 && <Badge>+{p.tags.length - 3}</Badge>}
        </div>
      );
    case "proxy":
      return (
        <span className="truncate font-mono text-xs text-muted">
          {p.sealed ? "••••" : proxyLabel(p.proxy) || "—"}
        </span>
      );
    case "fingerprint":
      // Passthrough: the stored record is not what sites see.
      if (p.fingerprintOptions?.passthrough === true) return <span className="truncate text-xs text-muted">{t("profiles.fp.passthrough")}</span>;
      return p.fingerprint ? (
        <span
          className="truncate text-xs text-muted"
          title={p.fingerprint.userAgent}
        >
          {p.fingerprint.screen.width}×{p.fingerprint.screen.height} ·{" "}
          {p.fingerprint.gpu.renderer
            .replace(/^ANGLE \(([^,]+),\s*/, "$1 ")
            .slice(0, 40)}
        </span>
      ) : (
        <span className="text-muted">—</span>
      );
    case "notes":
      return (
        <span className="truncate text-xs text-muted">
          {p.sealed ? "••••" : notesPlainText(p.notes) || "—"}
        </span>
      );
    case "lastOpenedAt":
      return (
        <span className="text-xs text-muted">
          {relative(p.lastOpenedAt, i18n.language)}
        </span>
      );
    case "createdAt":
      return (
        <span className="text-xs text-muted">
          {relative(p.createdAt, i18n.language)}
        </span>
      );
    case "openCount":
      return (
        <span className="text-xs tabular-nums text-muted">{p.openCount}</span>
      );
  }
}

/* ------------------------------------------------------------ table */

function Table({
  rows,
  prefs,
}: {
  rows: Profile[];
  prefs: ReturnType<typeof tablePrefs>;
}) {
  const { t } = useTranslation();
  const selected = useProfiles((s) => s.selected);
  const anchor = useProfiles((s) => s.anchor);
  const setSelected = useProfiles((s) => s.setSelected);
  const detailsId = useProfiles((s) => s.detailsId);
  const setDetails = useProfiles((s) => s.setDetails);
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(600);
  const [menu, setMenu] = useState<{
    at: { x: number; y: number };
    ids: string[];
  } | null>(null);
  const [dropRow, setDropRow] = useState<string | null>(null);
  const [dragCol, setDragCol] = useState<ColumnId | null>(null);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    setHeight(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  const template = `36px ${prefs.columns.map((c) => COLUMN_WIDTH[c]).join(" ")} 96px`;
  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - 8);
  const last = Math.min(
    rows.length,
    Math.ceil((scrollTop + height) / ROW_H) + 8,
  );
  const visible = rows.slice(first, last);

  const click = (e: React.MouseEvent, p: Profile) => {
    if (e.shiftKey && anchor) {
      const a = rows.findIndex((r) => r.id === anchor);
      const b = rows.findIndex((r) => r.id === p.id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        const range = rows.slice(lo, hi + 1).map((r) => r.id);
        setSelected(
          e.ctrlKey || e.metaKey
            ? [...new Set([...selected, ...range])]
            : range,
        );
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      setSelected(
        selectedSet.has(p.id)
          ? selected.filter((x) => x !== p.id)
          : [...selected, p.id],
        p.id,
      );
      return;
    }
    setSelected([p.id], p.id);
    setDetails(p.id);
  };

  const onDragStart = (e: DragEvent, p: Profile) => {
    const ids = selectedSet.has(p.id) ? selected : [p.id];
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
    e.dataTransfer.effectAllowed = "move";
    const ghost = document.createElement("div");
    ghost.textContent =
      ids.length > 1
        ? t("profiles.table.dragMany", { count: ids.length })
        : p.name;
    ghost.style.cssText =
      "position:fixed;top:-100px;padding:4px 10px;border-radius:8px;background:var(--accent);color:#fff;font-size:12px";
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 10, 10);
    setTimeout(() => ghost.remove(), 0);
  };

  const onRowDrop = (e: DragEvent, target: Profile) => {
    setDropRow(null);
    const raw = e.dataTransfer.getData(DRAG_TYPE);
    if (!raw || prefs.sort !== "manual") return;
    e.preventDefault();
    const moving = JSON.parse(raw) as string[];
    if (moving.includes(target.id)) return;
    const order = rows.map((r) => r.id).filter((id) => !moving.includes(id));
    order.splice(order.indexOf(target.id), 0, ...moving);
    void profilesApi.reorder(order);
  };

  const allSelected =
    rows.length > 0 && rows.every((r) => selectedSet.has(r.id));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        tabIndex={0}
        className="min-h-0 flex-1 overflow-auto outline-none"
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        onKeyDown={(e) => {
          const mod = e.ctrlKey || e.metaKey;
          // Edits by key are off for team profiles this person may only open.
          const status = useSync.getState().status;
          const all = useProfiles.getState().profiles;
          const readOnly = selected.some((id) => {
            const p = all[id];
            return !!p && !teamCanEdit(status, p.team, p.groupId);
          });
          if (readOnly && (e.key === "Delete" || e.key === "F2" || (e.key === "Enter" && !mod))) {
            e.preventDefault();
            return;
          }
          if (mod && e.key.toLowerCase() === "a") {
            e.preventDefault();
            setSelected(rows.map((r) => r.id));
          } else if (e.key === "Escape") setSelected([], null);
          else if (e.key === "Delete" && selected.length) {
            e.preventDefault();
            const inTrash = selected.every(
              (id) => useProfiles.getState().profiles[id]?.deletedAt,
            );
            if (inTrash)
              useProfiles
                .getState()
                .openDialog({ kind: "confirmDelete", ids: selected });
            else void trashProfiles(selected);
          } else if (
            (e.key === "ArrowDown" || e.key === "ArrowUp") &&
            rows.length
          ) {
            e.preventDefault();
            const i = rows.findIndex((r) => r.id === (anchor ?? selected[0]));
            const next =
              rows[
                Math.max(
                  0,
                  Math.min(
                    rows.length - 1,
                    i + (e.key === "ArrowDown" ? 1 : -1),
                  ),
                )
              ];
            if (e.shiftKey)
              setSelected([...new Set([...selected, next.id])], next.id);
            else {
              setSelected([next.id], next.id);
              setDetails(next.id);
            }
            const top = rows.indexOf(next) * ROW_H;
            const el = scroller.current;
            if (
              el &&
              (top < el.scrollTop ||
                top + ROW_H + HEADER_H > el.scrollTop + el.clientHeight)
            )
              el.scrollTop = top - el.clientHeight / 2;
          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && selected.length) {
            void openProfiles(selected);
          } else if (e.key === "Enter" && selected.length === 1) {
            const p = useProfiles.getState().profiles[selected[0]];
            if (p)
              useProfiles
                .getState()
                .openDialog(
                  p.sealed
                    ? {
                        kind: "unlock",
                        id: p.id,
                        then: () =>
                          useProfiles
                            .getState()
                            .openDialog({ kind: "edit", id: p.id }),
                      }
                    : { kind: "edit", id: p.id },
                );
          } else if (e.key === "F2" && selected.length === 1) {
            const p = useProfiles.getState().profiles[selected[0]];
            if (p)
              void askText(t("profiles.actions.rename"), {
                initial: p.name,
              }).then((name) => {
                if (name && name.trim() !== p.name)
                  void withUnlock(p.id, () =>
                    profilesApi.update(p.id, { name: name.trim() }),
                  );
              });
          }
        }}
      >
        {/* The header scrolls sideways with the rows and stays on top. */}
        <div className="min-w-max">
          <div
            className="sticky top-0 z-10 grid items-center border-b border-line bg-panel px-2 text-[11px] font-semibold tracking-wide text-muted uppercase"
            style={{ gridTemplateColumns: template, height: HEADER_H }}
          >
            <div className="flex justify-center">
              <Checkbox
                checked={allSelected}
                indeterminate={selected.length > 0}
                onChange={(v) =>
                  setSelected(v ? rows.map((r) => r.id) : [], null)
                }
              />
            </div>
            {prefs.columns.map((c) => {
              const sortKey = SORT_FOR_COLUMN[c];
              const sorted = sortKey && prefs.sort === sortKey;
              return (
                <div
                  key={c}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(COLUMN_DRAG, c);
                    setDragCol(c);
                  }}
                  onDragEnd={() => setDragCol(null)}
                  onDragOver={(e) =>
                    e.dataTransfer.types.includes(COLUMN_DRAG) &&
                    e.preventDefault()
                  }
                  onDrop={(e) => {
                    const from = e.dataTransfer.getData(
                      COLUMN_DRAG,
                    ) as ColumnId;
                    if (!from || from === c) return;
                    const cols = prefs.columns.filter((x) => x !== from);
                    cols.splice(cols.indexOf(c), 0, from);
                    saveTablePrefs({ columns: cols });
                  }}
                  onClick={() =>
                    sortKey &&
                    saveTablePrefs(
                      sorted
                        ? { desc: !prefs.desc }
                        : { sort: sortKey, desc: false },
                    )
                  }
                  className={cx(
                    "flex min-w-0 cursor-default items-center gap-1 px-2 select-none",
                    sortKey && "cursor-pointer hover:text-fg",
                    dragCol === c && "opacity-50",
                  )}
                >
                  <span className="truncate">{t(`profiles.columns.${c}`)}</span>
                  {sorted && (
                    <ChevronDown
                      size={12}
                      className={cx(
                        "shrink-0 transition-transform",
                        !prefs.desc && "rotate-180",
                      )}
                    />
                  )}
                </div>
              );
            })}
            <div className="sticky right-0 h-full border-l border-line/60 bg-panel" />
          </div>
          <div
            style={{ height: rows.length * ROW_H + 96, position: "relative" }}
          >
            {visible.map((p, i) => {
              const isSel = selectedSet.has(p.id);
              return (
                <div
                  key={p.id}
                  data-profile={p.id}
                  draggable
                  onDragStart={(e) => onDragStart(e, p)}
                  onDragOver={(e) => {
                    if (
                      prefs.sort === "manual" &&
                      e.dataTransfer.types.includes(DRAG_TYPE)
                    ) {
                      e.preventDefault();
                      setDropRow(p.id);
                    }
                  }}
                  onDragLeave={() => setDropRow((x) => (x === p.id ? null : x))}
                  onDrop={(e) => onRowDrop(e, p)}
                  onClick={(e) => click(e, p)}
                  onDoubleClick={() =>
                    useProfiles
                      .getState()
                      .openDialog(
                        p.sealed
                          ? {
                              kind: "unlock",
                              id: p.id,
                              then: () =>
                                useProfiles
                                  .getState()
                                  .openDialog({ kind: "edit", id: p.id }),
                            }
                          : { kind: "edit", id: p.id },
                      )
                  }
                  onContextMenu={(e) => {
                    e.preventDefault();
                    const ids = isSel ? selected : [p.id];
                    if (!isSel) setSelected([p.id], p.id);
                    setMenu({ at: { x: e.clientX, y: e.clientY }, ids });
                  }}
                  className={cx(
                    "group absolute right-0 left-0 grid items-center border-b border-line/60 px-2 text-sm",
                    isSel ? "bg-accent/10" : "hover:bg-panel-2/70",
                    detailsId === p.id &&
                      "shadow-[inset_3px_0_0_var(--accent)]",
                    dropRow === p.id && "shadow-[inset_0_2px_0_var(--accent)]",
                    p.deletedAt && "opacity-70",
                  )}
                  style={{
                    top: (first + i) * ROW_H,
                    height: ROW_H,
                    gridTemplateColumns: template,
                  }}
                >
                  <div className="flex items-center justify-center">
                    {prefs.sort === "manual" && (
                      <GripVertical
                        size={12}
                        className="absolute left-0.5 text-muted opacity-0 group-hover:opacity-60"
                      />
                    )}
                    <Checkbox
                      checked={isSel}
                      onChange={(v) =>
                        setSelected(
                          v
                            ? [...selected, p.id]
                            : selected.filter((x) => x !== p.id),
                          p.id,
                        )
                      }
                    />
                  </div>
                  {prefs.columns.map((c) => (
                    <div key={c} className="min-w-0 overflow-hidden px-2">
                      <Cell col={c} p={p} />
                    </div>
                  ))}
                  <div
                    // Pinned to the right edge so Open stays in reach however wide the table is.
                    className={cx(
                      "sticky right-0 flex h-full items-center justify-end border-l border-line/60 px-1.5",
                      isSel ? "bg-[color-mix(in_srgb,var(--accent)_10%,var(--panel))]" : "bg-panel",
                    )}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    {!p.deletedAt && <RunButton p={p} />}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {menu && (
        <ContextMenu
          at={menu.at}
          items={rowMenu(menu.ids)}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------ page */

function Jobs() {
  const { t } = useTranslation();
  const jobs = useProfiles((s) => s.jobs);
  const list = Object.values(jobs);
  if (!list.length) return null;
  return (
    <div className="flex flex-col gap-1 border-b border-line bg-panel px-4 py-2">
      {list.map((j) => (
        <div key={j.jobId} className="flex items-center gap-3 text-sm">
          <span className="w-56 truncate">
            {t(`profiles.jobs.${j.kind}`, { done: j.done, total: j.total })}
          </span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-panel-2">
            <div
              className="h-full bg-accent transition-all"
              style={{ width: `${j.total ? (j.done / j.total) * 100 : 0}%` }}
            />
          </div>
          {(j.kind === "create" || j.kind === "clone") && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => profilesApi.cancelJob(j.jobId)}
            >
              {t("common.cancel")}
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

function SelectionBar({ ids, inTrash }: { ids: string[]; inTrash: boolean }) {
  const { t } = useTranslation();
  const open = useProfiles((s) => s.openDialog);
  const setSelected = useProfiles((s) => s.setSelected);
  const profiles = useProfiles((s) => s.profiles);
  const syncStatus = useSync((s) => s.status);
  // A viewer's team profiles only open: the edits would be refused anyway.
  const readOnly = ids.some((id) => {
    const p = profiles[id];
    return !!p && !teamCanEdit(syncStatus, p.team, p.groupId);
  });
  return (
    // Floats over the table so choosing a row never shifts the rows under the pointer.
    <div className="absolute bottom-20 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-xl border border-line bg-panel px-3 py-2 text-sm shadow-lg">
      <span className="mr-2 font-medium">
        {t("profiles.selection.count", { count: ids.length })}
      </span>
      {inTrash ? (
        <>
          <Button size="sm" onClick={() => restoreProfiles(ids)}>
            <RotateCcw size={13} /> {t("profiles.actions.restore")}
          </Button>
          <Button
            size="sm"
            variant="danger"
            onClick={() => open({ kind: "confirmDelete", ids })}
          >
            <Trash2 size={13} /> {t("profiles.actions.deleteForever")}
          </Button>
        </>
      ) : (
        <>
          <Button size="sm" variant="primary" onClick={() => void openProfiles(ids)} disabled={ids.every((id) => profiles[id]?.run)}>
            <Play size={12} className="fill-current" /> {t("profiles.run.open")}
          </Button>
          {ids.some((id) => profiles[id]?.run) && (
            <Button size="sm" onClick={() => void closeProfiles(ids)}>
              <Square size={11} className="fill-current" /> {t("profiles.run.close")}
            </Button>
          )}
          {ids.filter((id) => profiles[id]?.run).length > 1 && (
            <Button size="sm" onClick={() => void arrangeWindows(ids)} title={t("profiles.run.arrangeHint")}>
              <LayoutGrid size={13} /> {t("profiles.run.arrange")}
            </Button>
          )}
          {!readOnly && (
            <>
              <Button size="sm" onClick={() => open({ kind: "assignProxies", ids })}>
                <Network size={13} /> {t("proxies.assignShort")}
              </Button>
              <Button size="sm" onClick={() => open({ kind: "bulkEdit", ids })}>
                <Pencil size={13} /> {t("profiles.actions.bulkEditShort")}
              </Button>
            </>
          )}
          <Button size="sm" onClick={() => open({ kind: "export", ids })}>
            <Download size={13} /> {t("profiles.actions.export")}
          </Button>
          {!readOnly && (
            <Button size="sm" variant="danger" onClick={() => trashProfiles(ids)}>
              <Trash2 size={13} /> {t("profiles.actions.trash")}
            </Button>
          )}
        </>
      )}
      <IconButton
        label={t("profiles.selection.clear")}
        onClick={() => setSelected([], null)}
      >
        <X size={14} />
      </IconButton>
    </div>
  );
}

export function ProfilesPage() {
  const { t } = useTranslation();
  const loaded = useProfiles((s) => s.loaded);
  const profiles = useProfiles((s) => s.profiles);
  const library = useProfiles((s) => s.library);
  const scope = useProfiles((s) => s.scope);
  const search = useProfiles((s) => s.search);
  const setSearch = useProfiles((s) => s.setSearch);
  const filters = useProfiles((s) => s.filters);
  const selected = useProfiles((s) => s.selected);
  const detailsId = useProfiles((s) => s.detailsId);
  const openDialog = useProfiles((s) => s.openDialog);
  const settings = useApp((s) => s.settings);
  const searchRef = useRef<HTMLInputElement>(null);
  const prefs = useMemo(() => tablePrefs(), [settings]);

  const rows = useMemo(() => {
    const list = Object.values(profiles).filter(
      (p) => inScope(p, scope) && matches(p, search, filters, library),
    );
    return sortProfiles(
      list,
      scope.kind === "trash" ? "updatedAt" : prefs.sort,
      scope.kind === "trash" ? true : prefs.desc,
      library,
    );
  }, [profiles, scope, search, filters, library, prefs]);

  const focusSearch = useCallback((e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    }
  }, []);
  useEffect(() => {
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, [focusSearch]);

  const total = Object.values(profiles).filter((p) => !p.deletedAt).length;
  const scopeTitle =
    scope.kind === "group"
      ? (library.groups.find((g) => g.id === scope.id)?.name ?? "")
      : scope.kind === "team"
        ? (useSync.getState().status?.teams.find((x) => x.id === scope.id)?.name ?? "")
        : t(`profiles.scope.${scope.kind}`);
  const anyFilter =
    search.trim() !== "" ||
    JSON.stringify(filters) !== JSON.stringify(EMPTY_FILTERS);
  const trashCount = Object.values(profiles).filter((p) => p.deletedAt).length;

  return (
    <div className="flex h-full">
      <GroupsPanel />
      <div className="relative flex min-w-0 flex-1 flex-col">
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-4">
          <h1 className="mr-2 max-w-48 truncate text-lg font-semibold">
            {scopeTitle}
          </h1>
          <div className="relative max-w-sm flex-1">
            <Search
              size={14}
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted"
            />
            <input
              ref={searchRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setSearch("")}
              placeholder={t("profiles.searchPlaceholder")}
              className="h-9 w-full rounded-lg border border-line bg-panel pr-3 pl-8 text-sm outline-none placeholder:text-muted focus:border-accent"
            />
          </div>
          <FilterMenu />
          <ViewMenu prefs={prefs} />
          <div className="flex-1" />
          {scope.kind === "trash" ? (
            <Button
              variant="danger"
              disabled={trashCount === 0}
              onClick={async () => {
                if (
                  await askConfirm(
                    t("profiles.trash.emptyTitle"),
                    t("profiles.trash.emptyBody", { count: trashCount }),
                    { danger: true, confirmLabel: t("profiles.trash.empty") },
                  )
                ) {
                  const r = await profilesApi.emptyTrash();
                  toast(
                    "success",
                    t("profiles.toast.deleted", { count: r.updated.length }),
                  );
                }
              }}
            >
              <Trash2 size={14} /> {t("profiles.trash.empty")}
            </Button>
          ) : (
            <>
              <MenuButton
                label={t("profiles.more")}
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-line hover:bg-panel-2"
                items={[
                  {
                    label: t("profiles.import.title"),
                    icon: <Upload size={13} />,
                    onSelect: () => openDialog({ kind: "import" }),
                  },
                  {
                    label: t("profiles.importOther.menu"),
                    icon: <Globe size={13} />,
                    onSelect: () => openDialog({ kind: "importOther" }),
                  },
                  {
                    label: t("profiles.actions.exportAll"),
                    icon: <Download size={13} />,
                    disabled: rows.length === 0,
                    onSelect: () =>
                      openDialog({
                        kind: "export",
                        ids: rows.map((r) => r.id),
                      }),
                  },
                  { separator: true },
                  {
                    label: t("profiles.library.templates"),
                    icon: <Layers size={13} />,
                    onSelect: () =>
                      openDialog({ kind: "library", tab: "templates" }),
                  },
                  {
                    label: t("profiles.library.manage"),
                    icon: <Library size={13} />,
                    onSelect: () =>
                      openDialog({ kind: "library", tab: "groups" }),
                  },
                  { separator: true },
                  {
                    label: t("profiles.run.arrange"),
                    icon: <LayoutGrid size={13} />,
                    onSelect: () => void arrangeWindows(),
                  },
                  {
                    label: t("profiles.run.closeAll"),
                    icon: <Square size={13} />,
                    onSelect: () =>
                      void closeProfiles(
                        Object.values(useProfiles.getState().profiles)
                          .filter((p) => p.run)
                          .map((p) => p.id),
                      ),
                  },
                  { separator: true },
                  {
                    label: t("profiles.actions.lockAll"),
                    icon: <Lock size={13} />,
                    onSelect: () => void profilesApi.lockAll(),
                  },
                  {
                    label: t("profiles.backup.menu"),
                    icon: <Download size={13} />,
                    onSelect: () =>
                      useApp.getState().navigate("settings", "backup"),
                  },
                ]}
              >
                <MoreHorizontal size={16} />
              </MenuButton>
              <div className="flex">
                <Button
                  variant="primary"
                  className="rounded-r-none"
                  onClick={() => openDialog({ kind: "create" })}
                >
                  <Plus size={15} /> {t("profiles.new")}
                </Button>
                <MenuButton
                  label={t("profiles.newFrom")}
                  className="inline-flex h-9 items-center rounded-r-lg border-l border-white/20 bg-accent px-2 text-white hover:brightness-110"
                  items={[
                    {
                      label: t("profiles.new"),
                      icon: <Plus size={13} />,
                      hint: "Ctrl+N",
                      onSelect: () => openDialog({ kind: "create" }),
                    },
                    ...(library.templates.length
                      ? [
                          { separator: true },
                          ...library.templates.map((tpl) => ({
                            label: tpl.name,
                            icon: <Layers size={13} />,
                            onSelect: () =>
                              openDialog({ kind: "create", template: tpl }),
                          })),
                        ]
                      : []),
                    { separator: true },
                    {
                      label: t("profiles.import.title"),
                      icon: <Upload size={13} />,
                      onSelect: () => openDialog({ kind: "import" }),
                    },
                    {
                      label: t("profiles.importOther.menu"),
                      icon: <Globe size={13} />,
                      onSelect: () => openDialog({ kind: "importOther" }),
                    },
                  ]}
                >
                  <ChevronDown size={14} />
                </MenuButton>
              </div>
            </>
          )}
        </div>
        <Jobs />
        {selected.length > 0 && (
          <SelectionBar ids={selected} inTrash={scope.kind === "trash"} />
        )}
        {!loaded ? (
          <div className="flex flex-1 items-center justify-center text-sm text-muted">
            {t("common.loading")}
          </div>
        ) : total === 0 && scope.kind !== "trash" ? (
          <EmptyState
            icon={<Users size={26} />}
            title={t("profiles.emptyTitle")}
            body={t("profiles.emptyBody")}
            action={
              <div className="flex gap-2">
                <Button
                  variant="primary"
                  onClick={() => openDialog({ kind: "create" })}
                >
                  <Plus size={15} /> {t("profiles.new")}
                </Button>
                <Button onClick={() => openDialog({ kind: "import" })}>
                  <Upload size={15} /> {t("profiles.import.title")}
                </Button>
              </div>
            }
          />
        ) : rows.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-muted">
            {scope.kind === "trash"
              ? t("profiles.trash.emptyState")
              : anyFilter
                ? t("profiles.noMatch")
                : t("profiles.groupEmpty")}
            {anyFilter && (
              <Button
                size="sm"
                onClick={() => {
                  setSearch("");
                  useProfiles.getState().setFilters(EMPTY_FILTERS);
                }}
              >
                {t("profiles.filters.clear")}
              </Button>
            )}
          </div>
        ) : (
          <Table rows={rows} prefs={prefs} />
        )}
        {scope.kind === "trash" &&
          settings &&
          settings.trashRetentionDays > 0 && (
            <div className="border-t border-line px-4 py-1.5 text-xs text-muted">
              {t("profiles.trash.retention", {
                days: settings.trashRetentionDays,
              })}
            </div>
          )}
        {rows.length > 0 && (
          <div className="flex h-7 shrink-0 items-center border-t border-line px-4 text-[11px] text-muted">
            {t("profiles.footer", {
              shown: rows.length,
              total: Object.values(profiles).filter((p) => inScope(p, scope))
                .length,
            })}
          </div>
        )}
      </div>
      {detailsId && <ProfileDetails id={detailsId} />}
      <ProfileDialogs />
    </div>
  );
}
