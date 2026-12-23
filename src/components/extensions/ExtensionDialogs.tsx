/** Adding extensions (store, search, file), giving them to profiles and groups, and their details. */
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ExternalLink, FileUp, FolderOpen, Loader2, Plus, Search, Star, Users } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { localeOf } from "@/lib/languages";
import { ProfileMultiPicker, useProfileList } from "@/components/cookies/ProfilePickers";
import { EngineTag, ExtIcon, RiskBadge, RiskList } from "@/components/extensions/ExtIcon";
import { Badge, Button, Checkbox, cx, Dialog, Input, Segmented, Select } from "@/components/ui";
import { type AmoResult, type Extension, extensionsApi, POPULAR, STORE_HOME, useExtensions, worstRisk } from "@/lib/extensions";
import type { EngineId } from "@/lib/ipc";
import { errorCode, errorText, useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";

function openLink(url: string) {
  void import("@tauri-apps/plugin-opener").then((m) => m.openUrl(url));
}

function compact(n: number, lang: string): string {
  return new Intl.NumberFormat(lang, { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

/* ------------------------------------------------------------ add */

type AddTab = "cws" | "amo" | "file";

export function AddExtensionDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (e: Extension) => void }) {
  const { t, i18n } = useTranslation();
  const toast = useApp((s) => s.toast);
  const list = useExtensions((s) => s.list);
  const [tab, setTab] = useState<AddTab>("cws");
  const [ref, setRef] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // AMO search
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<AmoResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  // file
  const [file, setFile] = useState<{ path: string; folder: boolean } | null>(null);
  const [fileEngine, setFileEngine] = useState<EngineId>("camouwolf");

  const have = useMemo(() => new Set(list.map((e) => `${e.engine}:${e.storeId}`)), [list]);
  const haveSlug = useMemo(() => new Set(list.filter((e) => e.slug).map((e) => e.slug)), [list]);

  const add = async (input: Parameters<typeof extensionsApi.add>[0], key: string) => {
    setBusy(key);
    setError(null);
    try {
      const e = await extensionsApi.add(input);
      if (key === "ref") setRef("");
      if (key === "file") setFile(null);
      toast("success", t("extensions.added", { name: e.name, version: e.version }));
      if (!e.fitsEngine) toast("info", t("extensions.notFit", { name: e.name }));
      onAdded(e);
    } catch (e) {
      setError(errorCode(e) === "exists" ? t(input.source === "file" ? "extensions.existsFile" : "extensions.exists") : errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const search = async () => {
    if (!query.trim()) return;
    setSearching(true);
    setError(null);
    try {
      setResults((await extensionsApi.search(query.trim())).results);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSearching(false);
    }
  };

  const pickFile = async (folder: boolean) => {
    const p = await openDialog(
      folder ? { directory: true } : { filters: [{ name: t("extensions.fileKinds"), extensions: ["crx", "xpi", "zip"] }] },
    );
    if (typeof p !== "string") return;
    setFile({ path: p, folder });
    if (/\.xpi$/i.test(p)) setFileEngine("camoucat");
    else if (/\.crx$/i.test(p)) setFileEngine("camouwolf");
  };

  const popular = POPULAR.filter((x) => (tab === "cws" ? x.cws : x.amo));

  return (
    <Dialog open onClose={onClose} title={t("extensions.addTitle")} width="max-w-2xl">
      <div className="space-y-4">
        <Segmented<AddTab>
          value={tab}
          onChange={(v) => {
            setTab(v);
            setError(null);
            setRef("");
          }}
          options={[
            { value: "cws", label: t("extensions.source.cws") },
            { value: "amo", label: t("extensions.source.amo") },
            { value: "file", label: t("extensions.source.file") },
          ]}
        />
        <p className="text-xs text-muted">{t(`extensions.addHint.${tab}`)}</p>

        {tab !== "file" && (
          <div className="flex gap-2">
            <Input
              className="flex-1"
              placeholder={t(`extensions.refPlaceholder.${tab}`)}
              value={ref}
              onChange={(e) => setRef(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && ref.trim()) void add({ source: tab, ref: ref.trim() }, "ref");
              }}
            />
            <Button variant="primary" disabled={!ref.trim() || !!busy} onClick={() => void add({ source: tab, ref: ref.trim() }, "ref")}>
              {busy === "ref" ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
              {t("extensions.add")}
            </Button>
            <Button onClick={() => openLink(STORE_HOME[tab === "cws" ? "camouwolf" : "camoucat"])} title={t("extensions.openStore")}>
              <ExternalLink size={14} />
            </Button>
          </div>
        )}

        {tab === "amo" && (
          <div className="space-y-2">
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
                <Input
                  className="w-full pl-8"
                  placeholder={t("extensions.searchAmo")}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void search();
                  }}
                />
              </div>
              <Button disabled={!query.trim() || searching} onClick={() => void search()}>
                {searching ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />}
                {t("extensions.search")}
              </Button>
            </div>
            {results && (
              <div className="max-h-72 divide-y divide-line/60 overflow-y-auto rounded-lg border border-line">
                {results.map((r) => {
                  const added = have.has(`camoucat:${r.guid}`);
                  return (
                    <div key={r.guid} className="flex items-center gap-3 px-3 py-2">
                      <ExtIcon src={r.icon} size={32} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-medium">{r.name}</span>
                          <span className="shrink-0 text-xs text-muted">{r.version}</span>
                        </div>
                        <div className="truncate text-xs text-muted" title={r.summary}>
                          {r.summary}
                        </div>
                        <div className="flex items-center gap-3 text-xs text-muted">
                          <span className="inline-flex items-center gap-1">
                            <Users size={11} /> {compact(r.users, localeOf(i18n.language))}
                          </span>
                          {r.rating != null && (
                            <span className="inline-flex items-center gap-1">
                              <Star size={11} /> {r.rating.toFixed(1)}
                            </span>
                          )}
                          <button type="button" className="hover:text-fg hover:underline" onClick={() => openLink(r.url)}>
                            {t("extensions.storePage")}
                          </button>
                        </div>
                      </div>
                      <Button size="sm" disabled={added || !!busy} onClick={() => void add({ source: "amo", ref: r.slug || r.guid }, r.guid)}>
                        {busy === r.guid ? <Loader2 size={14} className="animate-spin" /> : !added && <Plus size={14} />}
                        {added ? t("extensions.inLibrary") : t("extensions.add")}
                      </Button>
                    </div>
                  );
                })}
                {!results.length && <p className="p-4 text-center text-sm text-muted">{t("extensions.noResults")}</p>}
              </div>
            )}
          </div>
        )}

        {tab !== "file" && (
          <div>
            <div className="mb-2 text-xs font-medium text-muted">{t("extensions.popular")}</div>
            <div className="flex flex-wrap gap-2">
              {popular.map((x) => {
                const id = tab === "cws" ? x.cws! : x.amo!;
                const added = tab === "cws" ? have.has(`camouwolf:${id}`) : haveSlug.has(id);
                return (
                  <Button key={x.name} size="sm" disabled={added || !!busy} onClick={() => void add({ source: tab, ref: id }, x.name)}>
                    {busy === x.name ? <Loader2 size={13} className="animate-spin" /> : !added && <Plus size={13} />}
                    {x.name}
                    {added && <span className="text-muted">✓</span>}
                  </Button>
                );
              })}
            </div>
          </div>
        )}

        {tab === "file" && (
          <div className="space-y-3">
            <div className="flex gap-2">
              <Button onClick={() => void pickFile(false)}>
                <FileUp size={14} /> {t("extensions.chooseFile")}
              </Button>
              <Button onClick={() => void pickFile(true)}>
                <FolderOpen size={14} /> {t("extensions.chooseFolder")}
              </Button>
            </div>
            {file && <div className="truncate rounded-lg bg-panel-2 px-3 py-2 font-mono text-xs selectable">{file.path}</div>}
            <div className="flex items-center gap-3">
              <span className="text-sm">{t("extensions.forEngine")}</span>
              <Select<EngineId>
                value={fileEngine}
                onChange={setFileEngine}
                label={t("extensions.forEngine")}
                options={[
                  { value: "camouwolf", label: "Camouwolf (Chromium)" },
                  { value: "camoucat", label: "Camoucat (Firefox)" },
                ]}
              />
            </div>
            <div className="flex justify-end">
              <Button variant="primary" disabled={!file || !!busy} onClick={() => file && void add({ source: "file", path: file.path, engine: fileEngine }, "file")}>
                {busy === "file" ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
                {t("extensions.add")}
              </Button>
            </div>
          </div>
        )}

        {busy && <p className="text-xs text-muted">{t("extensions.fetching")}</p>}
        {error && <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger selectable">{error}</div>}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------ assign */

/**
 * Give extensions to profiles and groups, or take them away. With `extIds`
 * the profiles are chosen; with `profileIds` the extensions are.
 */
export function AssignExtensionsDialog({
  extIds,
  profileIds,
  initialMode = "add",
  onClose,
}: {
  extIds?: string[];
  profileIds?: string[];
  initialMode?: "add" | "remove";
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const all = useExtensions((s) => s.list);
  const refresh = useExtensions((s) => s.refresh);
  const profiles = useProfileList();
  const [mode, setMode] = useState<"add" | "remove">(initialMode);
  const [exts, setExts] = useState<string[]>(extIds ?? []);
  const [pids, setPids] = useState<string[]>(profileIds ?? []);
  const [gids, setGids] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const chosenExts = all.filter((e) => exts.includes(e.id));
  const engines = new Set(profiles.filter((p) => pids.includes(p.id)).map((p) => p.engine));
  const offEngine = chosenExts.length > 0 && pids.length > 0 && profiles.some((p) => pids.includes(p.id) && !chosenExts.some((e) => e.engine === p.engine));
  const risky = chosenExts.filter((e) => {
    const r = worstRisk(e);
    return r && r.level !== "low";
  });

  const run = async () => {
    setBusy(true);
    try {
      const r = await extensionsApi.assign({ ids: exts, profileIds: pids, groupIds: gids, mode });
      toast("success", t(mode === "add" ? "extensions.assigned" : "extensions.unassigned", { count: r.updated.length, groups: gids.length }));
      if (r.skipped.length) toast("info", t("extensions.skippedEngine", { count: r.skipped.length }));
      onClose();
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-xl"
      title={extIds ? t("extensions.assignTitle", { count: extIds.length }) : t("extensions.assignForProfiles", { count: profileIds?.length ?? 0 })}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant={mode === "remove" ? "danger" : "primary"} disabled={busy || !exts.length || (!pids.length && !gids.length)} onClick={() => void run()}>
            {mode === "add" ? t("extensions.assignRun") : t("extensions.unassignRun")}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Segmented<"add" | "remove">
          value={mode}
          onChange={setMode}
          options={[
            { value: "add", label: t("extensions.modeAdd") },
            { value: "remove", label: t("extensions.modeRemove") },
          ]}
        />
        {extIds ? (
          <div className="flex flex-wrap gap-2">
            {chosenExts.map((e) => (
              <span key={e.id} className="inline-flex items-center gap-1.5 rounded-lg bg-panel-2 px-2 py-1 text-sm">
                <ExtIcon src={e.icon} size={16} />
                {e.name}
                <EngineTag engine={e.engine} />
              </span>
            ))}
          </div>
        ) : (
          <ExtensionChecklist
            list={all.filter((e) => !engines.size || engines.has(e.engine)).sort((a, b) => a.engine.localeCompare(b.engine) || a.name.localeCompare(b.name))}
            value={exts}
            onChange={setExts}
          />
        )}
        {extIds ? (
          <ProfileMultiPicker value={pids} onChange={setPids} groupIds={gids} onGroups={setGids} />
        ) : (
          <p className="text-xs text-muted">{t("extensions.forChosenProfiles", { count: pids.length })}</p>
        )}
        <p className="text-xs text-muted">{t("extensions.engineNote")}</p>
        {mode === "add" && offEngine && <p className="text-xs text-warning">{t("extensions.offEngine")}</p>}
        {mode === "add" && risky.length > 0 && (
          <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2">
            {risky.map((e) => (
              <div key={e.id}>
                <div className="mb-1 text-sm font-medium">{e.name}</div>
                <RiskList risks={e.risks.filter((r) => r.level !== "low")} />
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** Extensions with checkboxes (assign dialog, profile form). */
export function ExtensionChecklist({
  list,
  value,
  onChange,
  locked,
}: {
  list: Extension[];
  value: string[];
  onChange: (ids: string[]) => void;
  /** Given by the group: shown ticked, not changeable here. */
  locked?: Map<string, string>;
}) {
  const { t } = useTranslation();
  if (!list.length) return <p className="rounded-lg border border-dashed border-line p-4 text-center text-sm text-muted">{t("extensions.noneForEngine")}</p>;
  return (
    <div className="max-h-72 divide-y divide-line/60 overflow-y-auto rounded-lg border border-line">
      {list.map((e) => {
        const from = locked?.get(e.id);
        return (
          <label key={e.id} className={cx("flex items-center gap-3 px-3 py-2", from ? "opacity-80" : "cursor-pointer hover:bg-panel-2")}>
            <Checkbox
              checked={!!from || value.includes(e.id)}
              disabled={!!from}
              onChange={(on) => onChange(on ? [...new Set([...value, e.id])] : value.filter((x) => x !== e.id))}
            />
            <ExtIcon src={e.icon} size={24} />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className={cx("truncate text-sm", !e.enabled && "text-muted line-through")}>{e.name}</span>
                <span className="shrink-0 text-xs text-muted">{e.version}</span>
              </span>
              {from && <span className="block text-xs text-muted">{t("extensions.fromGroup", { name: from })}</span>}
              {!e.enabled && <span className="block text-xs text-muted">{t("extensions.disabledNote")}</span>}
            </span>
            <RiskBadge e={e} />
          </label>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------ details */

export function ExtensionDetailsDialog({ ext, onClose }: { ext: Extension; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const groups = useProfiles((s) => s.library.groups);
  const profiles = useProfileList().filter((p) => p.extensions?.includes(ext.id));
  const when = (s: string | null) => (s ? new Date(s).toLocaleString(localeOf(i18n.language)) : "—");
  const row = (label: string, value: React.ReactNode) => (
    <div className="grid grid-cols-[9rem_1fr] gap-3 py-1 text-sm">
      <span className="text-muted">{label}</span>
      <span className="min-w-0 break-words selectable">{value}</span>
    </div>
  );
  return (
    <Dialog open onClose={onClose} width="max-w-xl" title={ext.name}>
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <ExtIcon src={ext.icon} size={48} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <EngineTag engine={ext.engine} />
              <Badge>{t(`extensions.source.${ext.source}`)}</Badge>
              <span className="text-sm text-muted">v{ext.version}</span>
              {ext.updateAvailable && <Badge color="#10b981">{t("extensions.newVersion", { version: ext.latestVersion })}</Badge>}
            </div>
            {ext.description && <p className="mt-1 text-sm text-muted selectable">{ext.description}</p>}
          </div>
        </div>
        <div>
          <div className="mb-1.5 text-xs font-medium tracking-wide text-muted uppercase">{t("extensions.risksTitle")}</div>
          <RiskList risks={ext.risks} />
          {!ext.fitsEngine && <p className="mt-2 text-sm text-warning">{t("extensions.notFit", { name: ext.name })}</p>}
        </div>
        <div className="divide-y divide-line/60">
          {row(t("extensions.d.id"), <span className="font-mono text-xs">{ext.chromeId ?? ext.geckoId ?? ext.storeId}</span>)}
          {row(t("extensions.d.permissions"), ext.permissions.length ? ext.permissions.join(", ") : "—")}
          {row(t("extensions.d.hosts"), ext.hostPermissions.length ? ext.hostPermissions.join(", ") : "—")}
          {row(t("extensions.d.manifest"), `Manifest V${ext.manifestVersion}`)}
          {row(t("extensions.d.usedBy"), profiles.length ? profiles.map((p) => p.name).join(", ") : "—")}
          {row(t("extensions.d.groups"), ext.groups.length ? groups.filter((g) => ext.groups.includes(g.id)).map((g) => g.name).join(", ") : "—")}
          {row(t("extensions.d.autoUpdate"), ext.source === "file" ? t("extensions.d.fileNoUpdate") : ext.autoUpdate ? t("common.on") : t("common.off"))}
          {ext.source !== "file" && row(t("extensions.d.checked"), `${when(ext.checkedAt)}${ext.checkError ? ` · ${ext.checkError}` : ""}`)}
          {ext.source === "file" && row(t("extensions.d.file"), <span className="font-mono text-xs">{ext.filePath}</span>)}
          {row(t("extensions.d.added"), when(ext.createdAt))}
          {row(t("extensions.d.folder"), <span className="font-mono text-xs">{ext.dir}</span>)}
        </div>
        {ext.storeUrl && (
          <Button size="sm" onClick={() => openLink(ext.storeUrl)}>
            <ExternalLink size={14} /> {t("extensions.storePage")}
          </Button>
        )}
      </div>
    </Dialog>
  );
}

/** The extensions every profile of a group loads (each takes those for its engine). */
export function GroupExtensionsDialog({ groupId, onClose }: { groupId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const group = useProfiles((s) => s.library.groups.find((g) => g.id === groupId));
  const list = useExtensions((s) => s.list);
  const loaded = useExtensions((s) => s.loaded);
  const refresh = useExtensions((s) => s.refresh);
  const [value, setValue] = useState<string[]>(group?.extensions ?? []);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!loaded) void refresh();
  }, [loaded, refresh]);
  if (!group) return null;
  const before = group.extensions ?? [];
  const save = async () => {
    setBusy(true);
    try {
      const add = value.filter((x) => !before.includes(x));
      const remove = before.filter((x) => !value.includes(x));
      if (add.length) await extensionsApi.assign({ ids: add, profileIds: [], groupIds: [groupId], mode: "add" });
      if (remove.length) await extensionsApi.assign({ ids: remove, profileIds: [], groupIds: [groupId], mode: "remove" });
      onClose();
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const sorted = [...list].sort((a, b) => a.engine.localeCompare(b.engine) || a.name.localeCompare(b.name));
  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-xl"
      title={t("extensions.groupTitle", { name: group.name })}
      footer={
        <>
          <Button className="mr-auto" onClick={() => setAdding(true)}>
            <Plus size={14} /> {t("extensions.addTitle")}
          </Button>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={busy} onClick={() => void save()}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-xs text-muted">{t("extensions.groupHint")}</p>
        {(["camouwolf", "camoucat"] as EngineId[]).map((eng) => {
          const part = sorted.filter((e) => e.engine === eng);
          return (
            <div key={eng} className="space-y-1.5">
              <EngineTag engine={eng} />
              <ExtensionChecklist list={part} value={value} onChange={setValue} />
            </div>
          );
        })}
      </div>
      {adding && <AddExtensionDialog onClose={() => setAdding(false)} onAdded={(e) => setValue((v) => [...new Set([...v, e.id])])} />}
    </Dialog>
  );
}
