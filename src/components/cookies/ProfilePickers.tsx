/** Choosing profiles on the Cookie page: one to work on, or several to copy to or to run the robot on. */
import { Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Badge, Checkbox, cx, Input } from "@/components/ui";
import { type Profile, useProfiles } from "@/lib/profiles";

function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/gi, "d").toLowerCase();
}

export function useProfileList(): Profile[] {
  const loaded = useProfiles((s) => s.loaded);
  const refresh = useProfiles((s) => s.refresh);
  useEffect(() => {
    if (!loaded) void refresh();
  }, [loaded, refresh]);
  const list = useProfiles(useShallow((s) => Object.values(s.profiles).filter((p) => !p.deletedAt)));
  return useMemo(() => [...list].sort((a, b) => a.name.localeCompare(b.name)), [list]);
}

export function RunDot({ p }: { p: Profile }) {
  const { t } = useTranslation();
  const state = p.run?.state;
  return (
    <span
      title={state ? t(`cookies.run.${state}`) : t("cookies.run.closed")}
      className={cx("inline-block h-2 w-2 shrink-0 rounded-full", state === "running" ? "bg-success" : state ? "bg-warning" : "bg-line")}
    />
  );
}

/** The left column: every profile, searchable; the chosen one is highlighted. */
export function ProfileSidebar({ value, onChange }: { value: string | null; onChange: (id: string) => void }) {
  const { t } = useTranslation();
  const list = useProfileList();
  const groups = useProfiles((s) => s.library.groups);
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const f = fold(q.trim());
    return f ? list.filter((p) => fold(p.name).includes(f)) : list;
  }, [list, q]);
  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-line">
      <div className="relative p-3 pb-2">
        <Search size={14} className="absolute top-1/2 left-5.5 -translate-y-1/2 text-muted" />
        <Input className="w-full pl-8" placeholder={t("cookies.searchProfiles")} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
        {shown.map((p) => {
          const group = groups.find((g) => g.id === p.groupId);
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => onChange(p.id)}
              className={cx(
                "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm",
                value === p.id ? "bg-accent/12 text-fg" : "text-muted hover:bg-panel-2 hover:text-fg",
              )}
            >
              <RunDot p={p} />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              {group && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: group.color }} title={group.name} />}
              <Badge className="shrink-0">{p.engine === "camouwolf" ? "Wolf" : "Cat"}</Badge>
            </button>
          );
        })}
        {!shown.length && <div className="px-2 py-6 text-center text-xs text-muted">{t("cookies.noProfiles")}</div>}
      </div>
    </aside>
  );
}

/** Several profiles (and, when given, whole groups), with search and select-all. */
export function ProfileMultiPicker({
  value,
  onChange,
  exclude,
  groupIds,
  onGroups,
  className,
}: {
  value: string[];
  onChange: (ids: string[]) => void;
  exclude?: string;
  groupIds?: string[];
  onGroups?: (ids: string[]) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const list = useProfileList().filter((p) => p.id !== exclude);
  const groups = useProfiles((s) => s.library.groups);
  const [q, setQ] = useState("");
  const f = fold(q.trim());
  const shown = f ? list.filter((p) => fold(p.name).includes(f)) : list;
  const chosen = new Set(value);
  const allShown = shown.length > 0 && shown.every((p) => chosen.has(p.id));
  const toggle = (id: string, on: boolean) => onChange(on ? [...new Set([...value, id])] : value.filter((x) => x !== id));
  return (
    <div className={cx("rounded-lg border border-line", className)}>
      {onGroups && groups.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1.5 border-b border-line px-3 py-2">
          <span className="w-full text-xs text-muted">{t("cookies.pickGroups")}</span>
          {groups.map((g) => (
            <Checkbox
              key={g.id}
              checked={!!groupIds?.includes(g.id)}
              onChange={(on) => onGroups(on ? [...(groupIds ?? []), g.id] : (groupIds ?? []).filter((x) => x !== g.id))}
              label={
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full" style={{ background: g.color }} />
                  {g.name}
                </span>
              }
            />
          ))}
        </div>
      )}
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <Checkbox
          checked={allShown}
          indeterminate={shown.some((p) => chosen.has(p.id))}
          onChange={(on) => {
            const ids = new Set(value);
            for (const p of shown) on ? ids.add(p.id) : ids.delete(p.id);
            onChange([...ids]);
          }}
        />
        <Input className="h-8 flex-1" placeholder={t("cookies.searchProfiles")} value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="shrink-0 text-xs text-muted">{t("cookies.chosen", { count: value.length })}</span>
      </div>
      <div className="max-h-56 overflow-y-auto py-1">
        {shown.map((p) => (
          <label key={p.id} className="flex cursor-pointer items-center gap-2 px-3 py-1 text-sm hover:bg-panel-2">
            <Checkbox checked={chosen.has(p.id)} onChange={(on) => toggle(p.id, on)} />
            <RunDot p={p} />
            <span className="min-w-0 flex-1 truncate">{p.name}</span>
            <span className="text-xs text-muted">{p.engine === "camouwolf" ? "Wolf" : "Cat"}</span>
          </label>
        ))}
        {!shown.length && <div className="px-3 py-4 text-center text-xs text-muted">{t("cookies.noProfiles")}</div>}
      </div>
    </div>
  );
}
