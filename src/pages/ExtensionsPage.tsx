/**
 * The extension library (70 to 73): extensions from the Chrome Web Store
 * (Camouwolf), addons.mozilla.org (Camoucat) or a file, given to profiles and
 * groups, kept up to date, with what each may do to the profile's proxy.
 */
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ArrowUpCircle, Blocks, ExternalLink, FileUp, Info, Loader2, MoreHorizontal, Plus, RefreshCw, Search, Trash2, UserMinus, Users } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm } from "@/components/Prompt";
import { AddExtensionDialog, AssignExtensionsDialog, ExtensionDetailsDialog } from "@/components/extensions/ExtensionDialogs";
import { EngineTag, ExtIcon, RiskBadge } from "@/components/extensions/ExtIcon";
import { Badge, Button, Checkbox, cx, EmptyState, Input, MenuButton, PageHeader, Switch } from "@/components/ui";
import { type Extension, extensionsApi, type UpdateResult, useExtensions, wireExtensions, worstRisk } from "@/lib/extensions";
import { errorText, useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";

type Filter = "all" | "camouwolf" | "camoucat" | "risky" | "updates";

function openLink(url: string) {
  void import("@tauri-apps/plugin-opener").then((m) => m.openUrl(url));
}

export function ExtensionsPage() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const { list, loaded, refresh } = useExtensions();
  const groups = useProfiles((s) => s.library.groups);
  const profilesLoaded = useProfiles((s) => s.loaded);
  const refreshProfiles = useProfiles((s) => s.refresh);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [adding, setAdding] = useState(false);
  const [assign, setAssign] = useState<{ ids: string[]; mode: "add" | "remove" } | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState<Set<string>>(new Set());

  useEffect(() => {
    wireExtensions();
    void refresh();
    if (!profilesLoaded) void refreshProfiles();
  }, [refresh, profilesLoaded, refreshProfiles]);

  const count = (f: Filter) => list.filter((e) => match(e, f)).length;
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return list
      .filter((e) => match(e, filter))
      .filter((e) => !q || `${e.name} ${e.description} ${e.storeId}`.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [list, filter, query]);

  useEffect(() => {
    const ids = new Set(shown.map((e) => e.id));
    setSelected((s) => {
      const next = new Set([...s].filter((id) => ids.has(id)));
      return next.size === s.size ? s : next;
    });
  }, [shown]);

  const sel = [...selected];
  const updates = list.filter((e) => e.updateAvailable);

  const checkUpdates = async () => {
    setChecking(true);
    try {
      const r = await extensionsApi.checkUpdates();
      const n = r.filter((x) => x.newer).length;
      toast(n ? "success" : "info", n ? t("extensions.updatesFound", { count: n }) : t("extensions.upToDate"));
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setChecking(false);
    }
  };

  const update = async (ids: string[]) => {
    setUpdating((s) => new Set([...s, ...ids]));
    try {
      const r: UpdateResult = await extensionsApi.update(ids);
      if (r.updated.length) toast("success", t("extensions.updated", { count: r.updated.length }));
      if (!r.updated.length && !r.failed.length) toast("info", t("extensions.upToDate"));
      for (const f of r.failed) toast("error", `${f.name}: ${f.error}`);
      for (const u of r.updated.filter((x) => x.newRisks.length)) {
        toast("error", t("extensions.newRisks", { name: u.name, risks: u.newRisks.map((c) => t(`extensions.riskShort.${c}`)).join(", ") }));
      }
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setUpdating((s) => new Set([...s].filter((x) => !ids.includes(x))));
    }
  };

  const remove = async (ids: string[]) => {
    const used = list.filter((e) => ids.includes(e.id)).reduce((n, e) => n + e.profiles + e.groups.length, 0);
    if (
      !(await askConfirm(t("extensions.deleteTitle", { count: ids.length }), used ? t("extensions.deleteUsed") : undefined, {
        danger: true,
        confirmLabel: t("common.delete"),
      }))
    )
      return;
    try {
      await extensionsApi.remove(ids);
      setSelected(new Set());
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const replaceFromFile = async (e: Extension) => {
    // Added from a folder: the new version is a folder too.
    const folder = !!e.filePath && !/\.(crx|xpi|zip)$/i.test(e.filePath);
    const p = await openDialog(folder ? { directory: true } : { filters: [{ name: t("extensions.fileKinds"), extensions: ["crx", "xpi", "zip"] }] });
    if (typeof p !== "string") return;
    setUpdating((s) => new Set([...s, e.id]));
    try {
      const r = await extensionsApi.add({ source: "file", path: p, replace: e.id });
      toast("success", t("extensions.replaced", { name: r.name, version: r.version }));
    } catch (err) {
      toast("error", errorText(err));
    } finally {
      setUpdating((s) => new Set([...s].filter((x) => x !== e.id)));
    }
  };

  const setEnabled = (ids: string[], enabled: boolean) => void extensionsApi.set({ ids, enabled }).catch((e) => toast("error", errorText(e)));

  const shownDetails = details ? list.find((e) => e.id === details) : null;
  const groupNames = (ids: string[]) => groups.filter((g) => ids.includes(g.id)).map((g) => g.name);

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={t("nav.extensions")}
        actions={
          <>
            {updates.length > 0 && (
              <Button size="sm" disabled={updating.size > 0} onClick={() => void update(updates.map((e) => e.id))}>
                <ArrowUpCircle size={14} />
                {t("extensions.updateAll", { count: updates.length })}
              </Button>
            )}
            <Button size="sm" disabled={checking || !list.some((e) => e.source !== "file")} onClick={() => void checkUpdates()}>
              <RefreshCw size={14} className={checking ? "animate-spin" : ""} />
              {t("extensions.checkUpdates")}
            </Button>
            <Button size="sm" variant="primary" onClick={() => setAdding(true)}>
              <Plus size={14} />
              {t("extensions.addTitle")}
            </Button>
          </>
        }
      />
      {loaded && !list.length ? (
        <EmptyState
          icon={<Blocks size={26} />}
          title={t("extensions.emptyTitle")}
          body={t("extensions.emptyBody")}
          action={
            <Button variant="primary" onClick={() => setAdding(true)}>
              <Plus size={14} />
              {t("extensions.addTitle")}
            </Button>
          }
        />
      ) : (
        <div className="flex min-h-0 flex-1">
          <aside className="w-52 shrink-0 space-y-0.5 overflow-y-auto border-r border-line p-3">
            {(["all", "camouwolf", "camoucat", "risky", "updates"] as Filter[]).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                className={cx(
                  "flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-sm",
                  filter === f ? "bg-panel-2 font-medium" : "text-muted hover:bg-panel-2/60 hover:text-fg",
                )}
              >
                <span className="truncate">{t(`extensions.filter.${f}`)}</span>
                <span className="text-xs tabular-nums text-muted">{count(f)}</span>
              </button>
            ))}
            <div className="mx-2 my-3 h-px bg-line" />
            <p className="px-2 text-xs leading-relaxed text-muted">{t("extensions.sideNote")}</p>
          </aside>
          <div className="relative flex min-w-0 flex-1 flex-col">
            <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
              <Checkbox
                checked={shown.length > 0 && selected.size === shown.length}
                indeterminate={selected.size > 0}
                onChange={(v) => setSelected(v ? new Set(shown.map((e) => e.id)) : new Set())}
              />
              <div className="relative flex-1">
                <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
                <Input className="w-full pl-8" placeholder={t("extensions.searchLibrary")} value={query} onChange={(e) => setQuery(e.target.value)} />
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              <div className="mb-16 divide-y divide-line/60">
                {shown.map((e) => {
                  const busy = updating.has(e.id);
                  const gnames = groupNames(e.groups);
                  return (
                    <div
                      key={e.id}
                      className={cx("flex items-center gap-3 px-4 py-3 hover:bg-panel-2/50", selected.has(e.id) && "bg-accent/5")}
                      onDoubleClick={() => setDetails(e.id)}
                    >
                      <Checkbox
                        checked={selected.has(e.id)}
                        onChange={(v) =>
                          setSelected((s) => {
                            const n = new Set(s);
                            if (v) n.add(e.id);
                            else n.delete(e.id);
                            return n;
                          })
                        }
                      />
                      <ExtIcon src={e.icon} size={36} className={cx(!e.enabled && "opacity-40 grayscale")} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <button type="button" className={cx("truncate text-left font-medium hover:underline", !e.enabled && "text-muted")} onClick={() => setDetails(e.id)}>
                            {e.name}
                          </button>
                          <span className="text-xs text-muted">{e.version}</span>
                          <EngineTag engine={e.engine} />
                          {e.source === "file" && <Badge>{t("extensions.source.file")}</Badge>}
                          <RiskBadge e={e} />
                          {e.updateAvailable && (
                            <Badge color="#10b981" title={t("extensions.newVersion", { version: e.latestVersion })}>
                              {t("extensions.newVersionShort", { version: e.latestVersion })}
                            </Badge>
                          )}
                          {!e.fitsEngine && <Badge color="#f59e0b" title={t("extensions.notFit", { name: e.name })}>{t("extensions.notFitShort")}</Badge>}
                        </div>
                        <div className="truncate text-xs text-muted" title={e.description}>
                          {e.description}
                        </div>
                        <div className="mt-0.5 text-xs text-muted">
                          {e.profiles || gnames.length
                            ? [e.profiles ? t("extensions.usedProfiles", { count: e.profiles }) : null, gnames.length ? t("extensions.usedGroups", { names: gnames.join(", ") }) : null]
                                .filter(Boolean)
                                .join(" · ")
                            : t("extensions.unused")}
                        </div>
                      </div>
                      {busy && <Loader2 size={16} className="animate-spin text-muted" />}
                      <Switch checked={e.enabled} onChange={(v) => setEnabled([e.id], v)} label={t("extensions.enabled")} />
                      <Button size="sm" onClick={() => setAssign({ ids: [e.id], mode: "add" })}>
                        <Users size={14} />
                        {t("extensions.assign")}
                      </Button>
                      <MenuButton
                        label={t("common.more")}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted hover:bg-panel-2 hover:text-fg"
                        items={[
                          { label: t("extensions.details"), icon: <Info size={14} />, onSelect: () => setDetails(e.id) },
                          { label: t("extensions.unassign"), icon: <UserMinus size={14} />, onSelect: () => setAssign({ ids: [e.id], mode: "remove" }) },
                          ...(e.source !== "file"
                            ? [
                                { label: t("extensions.updateNow"), icon: <ArrowUpCircle size={14} />, disabled: busy, onSelect: () => void update([e.id]) },
                                {
                                  label: e.autoUpdate ? t("extensions.autoUpdateOff") : t("extensions.autoUpdateOn"),
                                  icon: <RefreshCw size={14} />,
                                  onSelect: () => void extensionsApi.set({ ids: [e.id], autoUpdate: !e.autoUpdate }).catch((err) => toast("error", errorText(err))),
                                },
                              ]
                            : [{ label: t("extensions.replaceFile"), icon: <FileUp size={14} />, disabled: busy, onSelect: () => void replaceFromFile(e) }]),
                          ...(e.storeUrl ? [{ label: t("extensions.storePage"), icon: <ExternalLink size={14} />, onSelect: () => openLink(e.storeUrl) }] : []),
                          { separator: true },
                          { label: t("common.delete"), icon: <Trash2 size={14} />, danger: true, onSelect: () => void remove([e.id]) },
                        ]}
                      >
                        <MoreHorizontal size={16} />
                      </MenuButton>
                    </div>
                  );
                })}
              </div>
              {loaded && list.length > 0 && !shown.length && <p className="p-6 text-center text-sm text-muted">{t("extensions.noMatch")}</p>}
            </div>
            {selected.size > 0 && (
              <div className="absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2 text-sm whitespace-nowrap shadow-xl">
                <span className="font-medium">{t("extensions.selected", { count: selected.size })}</span>
                <Button size="sm" onClick={() => setAssign({ ids: sel, mode: "add" })}>
                  <Users size={14} />
                  {t("extensions.assign")}
                </Button>
                <Button size="sm" onClick={() => setAssign({ ids: sel, mode: "remove" })}>
                  <UserMinus size={14} />
                  {t("extensions.unassign")}
                </Button>
                <Button size="sm" disabled={updating.size > 0 || !sel.some((id) => list.find((e) => e.id === id)?.source !== "file")} onClick={() => void update(sel)}>
                  <ArrowUpCircle size={14} />
                  {t("extensions.updateNow")}
                </Button>
                <Button size="sm" onClick={() => setEnabled(sel, !list.filter((e) => selected.has(e.id)).every((e) => e.enabled))}>
                  {list.filter((e) => selected.has(e.id)).every((e) => e.enabled) ? t("extensions.disable") : t("extensions.enable")}
                </Button>
                <Button size="sm" variant="danger" onClick={() => void remove(sel)}>
                  <Trash2 size={14} />
                  {t("common.delete")}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
      {adding && (
        <AddExtensionDialog
          onClose={() => setAdding(false)}
          onAdded={() => undefined}
        />
      )}
      {assign && <AssignExtensionsDialog extIds={assign.ids} initialMode={assign.mode} onClose={() => setAssign(null)} />}
      {shownDetails && <ExtensionDetailsDialog ext={shownDetails} onClose={() => setDetails(null)} />}
    </div>
  );
}

function match(e: Extension, f: Filter): boolean {
  if (f === "all") return true;
  if (f === "camouwolf" || f === "camoucat") return e.engine === f;
  if (f === "risky") {
    const r = worstRisk(e);
    return !!r && r.level !== "low";
  }
  return e.updateAvailable;
}
