/**
 * A profile's site storage (69): localStorage and IndexedDB per site. A
 * closed profile shows its localStorage read from disk; changing anything,
 * and looking inside IndexedDB, needs the browser open.
 */
import { Database as DbIcon, HardDrive, Pencil, Play, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm } from "@/components/Prompt";
import { Badge, Button, cx, Dialog, IconButton, Input, Textarea } from "@/components/ui";
import { type Database, formatBytes, type IdbRecord, type OriginInfo, storageApi } from "@/lib/cookies";
import { errorText, openProfiles, type Profile } from "@/lib/profiles";
import { useApp } from "@/lib/store";

const PAGE = 50;

export function StorageView({ profile }: { profile: Profile }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [origins, setOrigins] = useState<OriginInfo[] | null>(null);
  const [origin, setOrigin] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [other, setOther] = useState("");
  const state = profile.run?.state ?? null;
  const live = state === "running" || state === "unresponsive";

  const load = useCallback(async () => {
    try {
      const r = await storageApi.origins(profile.id);
      setOrigins(r.origins);
    } catch (e) {
      toast("error", errorText(e));
      setOrigins([]);
    }
  }, [profile.id, toast]);

  useEffect(() => {
    setOrigin(null);
    setOrigins(null);
  }, [profile.id]);
  useEffect(() => {
    if (state !== "starting" && state !== "closing") void load();
  }, [load, state]);

  const shown = useMemo(() => (origins ?? []).filter((o) => !q.trim() || o.origin.includes(q.trim().toLowerCase())), [origins, q]);

  const openOther = () => {
    try {
      const u = new URL(/^https?:\/\//i.test(other.trim()) ? other.trim() : `https://${other.trim()}`);
      setOrigin(u.origin);
      setOther("");
    } catch {
      toast("error", t("cookies.storage.badOrigin"));
    }
  };

  return (
    <div className="flex min-w-0 flex-1">
      <div className="flex w-72 shrink-0 flex-col border-r border-line">
        <div className="flex items-center gap-1 border-b border-line p-2">
          <div className="relative flex-1">
            <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
            <Input className="h-8 w-full pl-8" placeholder={t("cookies.storage.searchSites")} value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <IconButton label={t("common.refresh")} onClick={() => void load()}>
            <RefreshCw size={14} />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {shown.map((o) => (
            <button
              key={o.origin}
              type="button"
              onClick={() => setOrigin(o.origin)}
              className={cx("w-full rounded-lg px-2.5 py-1.5 text-left", origin === o.origin ? "bg-accent/12" : "hover:bg-panel-2")}
            >
              <div className="truncate text-sm">{o.origin.replace(/^https:\/\//, "")}</div>
              <div className="flex gap-2 text-[11px] text-muted">
                {o.local !== null && <span>localStorage {o.local}</span>}
                {o.idb === null ? <span>IndexedDB</span> : o.idb.length > 0 && <span>IndexedDB {o.idb.length}</span>}
                <span className="ml-auto">{formatBytes(o.bytes)}</span>
              </div>
            </button>
          ))}
          {origins && !shown.length && <div className="px-2 py-6 text-center text-xs text-muted">{t("cookies.storage.noSites")}</div>}
        </div>
        {live && (
          <div className="flex gap-1 border-t border-line p-2">
            <Input className="h-8 flex-1" placeholder="https://example.com" value={other} onChange={(e) => setOther(e.target.value)} onKeyDown={(e) => e.key === "Enter" && openOther()} />
            <Button size="sm" disabled={!other.trim()} onClick={openOther}>
              {t("common.open")}
            </Button>
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto">
        {!live && (
          <div className="m-4 flex items-center gap-3 rounded-lg border border-line bg-panel-2/50 p-3 text-sm">
            <span className="flex-1 text-muted">{state ? t("cookies.where.busy") : t("cookies.storage.closedHint")}</span>
            {!state && (
              <Button size="sm" onClick={() => void openProfiles([profile.id])}>
                <Play size={14} />
                {t("cookies.storage.openProfile")}
              </Button>
            )}
          </div>
        )}
        {origin ? (
          <OriginPanel key={`${profile.id} ${origin} ${live}`} profile={profile} origin={origin} live={live} info={origins?.find((o) => o.origin === origin) ?? null} onChanged={() => void load()} />
        ) : (
          <div className="flex h-60 flex-col items-center justify-center gap-2 text-sm text-muted">
            <HardDrive size={22} />
            {t("cookies.storage.pickSite")}
          </div>
        )}
      </div>
    </div>
  );
}

function OriginPanel({ profile, origin, live, info, onChanged }: { profile: Profile; origin: string; live: boolean; info: OriginInfo | null; onChanged: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-6 p-4">
      <h2 className="truncate text-base font-semibold">{origin}</h2>
      <LocalStorageSection profile={profile} origin={origin} live={live} onChanged={onChanged} />
      <IndexedDbSection profile={profile} origin={origin} live={live} offlineNames={info?.idb ?? null} />
      {!live && <div className="text-xs text-muted">{t("cookies.storage.readOnly")}</div>}
    </div>
  );
}

function LocalStorageSection({ profile, origin, live, onChanged }: { profile: Profile; origin: string; live: boolean; onChanged: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [items, setItems] = useState<{ key: string; value: string }[] | null>(null);
  const [editing, setEditing] = useState<{ key: string; value: string; isNew: boolean } | null>(null);
  const load = useCallback(async () => {
    try {
      setItems((await storageApi.localGet(profile.id, origin)).items);
    } catch (e) {
      toast("error", errorText(e));
      setItems([]);
    }
  }, [profile.id, origin, toast]);
  useEffect(() => void load(), [load]);

  const apply = async (change: { set?: Record<string, string>; remove?: string[]; clear?: boolean }) => {
    try {
      await storageApi.localSet(profile.id, origin, change);
      await load();
      onChanged();
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  return (
    <section>
      <div className="mb-2 flex items-center gap-2">
        <h3 className="mr-auto text-sm font-semibold">
          localStorage <span className="font-normal text-muted">({items?.length ?? "…"})</span>
        </h3>
        {live && (
          <>
            <Button size="sm" onClick={() => setEditing({ key: "", value: "", isNew: true })}>
              <Plus size={14} />
              {t("common.add")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!items?.length}
              onClick={async () => {
                if (await askConfirm(t("cookies.storage.clearLocal", { origin }), undefined, { danger: true, confirmLabel: t("common.delete") })) await apply({ clear: true });
              }}
            >
              <Trash2 size={14} />
              {t("cookies.storage.clearAll")}
            </Button>
          </>
        )}
      </div>
      {items && items.length > 0 ? (
        <table className="w-full table-fixed rounded-lg border border-line text-sm">
          <tbody>
            {items.map((it) => (
              <tr key={it.key} className="group border-b border-line/60 last:border-b-0 hover:bg-panel-2/50">
                <td className="w-1/4 truncate px-3 py-1.5 font-mono text-xs" title={it.key}>
                  {it.key}
                </td>
                <td className="truncate px-2 py-1.5 font-mono text-xs text-muted" title={it.value.slice(0, 500)}>
                  {it.value}
                </td>
                <td className="w-20 px-2 py-1.5 text-right text-[11px] whitespace-nowrap text-muted">
                  {live ? (
                    <>
                      <IconButton label={t("common.edit")} className="h-6 w-6 opacity-0 group-hover:opacity-100" onClick={() => setEditing({ ...it, isNew: false })}>
                        <Pencil size={13} />
                      </IconButton>
                      <IconButton label={t("common.delete")} className="h-6 w-6 opacity-0 group-hover:opacity-100" onClick={() => void apply({ remove: [it.key] })}>
                        <Trash2 size={13} />
                      </IconButton>
                    </>
                  ) : (
                    formatBytes(it.value.length * 2)
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        items && <div className="text-xs text-muted">{t("cookies.storage.emptyLocal")}</div>
      )}
      {editing && (
        <Dialog
          open
          onClose={() => setEditing(null)}
          width="max-w-xl"
          title={editing.isNew ? t("cookies.storage.addItem") : editing.key}
          footer={
            <>
              <Button onClick={() => setEditing(null)}>{t("common.cancel")}</Button>
              <Button
                variant="primary"
                disabled={!editing.key}
                onClick={async () => {
                  await apply({ set: { [editing.key]: editing.value } });
                  setEditing(null);
                }}
              >
                {t("common.save")}
              </Button>
            </>
          }
        >
          <div className="space-y-3">
            {editing.isNew && <Input className="w-full font-mono" placeholder={t("cookies.storage.key")} value={editing.key} onChange={(e) => setEditing({ ...editing, key: e.target.value })} autoFocus />}
            <Textarea className="h-60 w-full font-mono text-xs" value={editing.value} onChange={(e) => setEditing({ ...editing, value: e.target.value })} />
            <JsonHint text={editing.value} />
          </div>
        </Dialog>
      )}
    </section>
  );
}

function JsonHint({ text }: { text: string }) {
  const { t } = useTranslation();
  const t0 = text.trim();
  if (!t0.startsWith("{") && !t0.startsWith("[")) return null;
  try {
    JSON.parse(t0);
    return <div className="text-xs text-success">{t("cookies.storage.jsonOk")}</div>;
  } catch (e) {
    return <div className="text-xs text-warning">{t("cookies.storage.jsonBad", { error: e instanceof Error ? e.message : "" })}</div>;
  }
}

function preview(v: unknown): string {
  const s = JSON.stringify(v);
  return s === undefined ? "undefined" : s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

function IndexedDbSection({ profile, origin, live, offlineNames }: { profile: Profile; origin: string; live: boolean; offlineNames: string[] | null }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [dbs, setDbs] = useState<Database[] | null>(null);
  const [sel, setSel] = useState<{ db: string; store: string } | null>(null);
  const load = useCallback(async () => {
    if (!live) return;
    try {
      const r = await storageApi.idbList(profile.id, origin);
      setDbs(r.databases);
      setSel((s) => s ?? (r.databases[0]?.stores[0] ? { db: r.databases[0].name, store: r.databases[0].stores[0].name } : null));
    } catch (e) {
      toast("error", errorText(e));
      setDbs([]);
    }
  }, [profile.id, origin, live, toast]);
  useEffect(() => void load(), [load]);

  if (!live) {
    return (
      <section>
        <h3 className="mb-2 text-sm font-semibold">IndexedDB</h3>
        <div className="text-xs text-muted">
          {offlineNames?.length ? t("cookies.storage.idbNames", { names: offlineNames.join(", ") }) : offlineNames === null ? t("cookies.storage.idbClosed") : t("cookies.storage.emptyIdb")}
        </div>
      </section>
    );
  }
  const current = dbs?.find((d) => d.name === sel?.db);
  const store = current?.stores.find((s) => s.name === sel?.store) ?? null;
  return (
    <section>
      <div className="mb-2 flex items-center gap-2">
        <h3 className="mr-auto text-sm font-semibold">
          IndexedDB <span className="font-normal text-muted">({dbs?.length ?? "…"})</span>
        </h3>
        <IconButton label={t("common.refresh")} onClick={() => void load()}>
          <RefreshCw size={14} />
        </IconButton>
      </div>
      {dbs && !dbs.length && <div className="text-xs text-muted">{t("cookies.storage.emptyIdb")}</div>}
      <div className="flex flex-wrap gap-1.5">
        {dbs?.map((d) =>
          d.stores.map((s) => (
            <button
              key={`${d.name}/${s.name}`}
              type="button"
              onClick={() => setSel({ db: d.name, store: s.name })}
              className={cx(
                "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs",
                sel?.db === d.name && sel.store === s.name ? "border-accent bg-accent/10" : "border-line hover:bg-panel-2",
              )}
            >
              <DbIcon size={12} />
              {d.name} / {s.name}
              <span className="text-muted">{s.count}</span>
            </button>
          )),
        )}
        {dbs?.filter((d) => !d.stores.length).map((d) => (
          <Badge key={d.name}>{t("cookies.storage.noStores", { name: d.name })}</Badge>
        ))}
      </div>
      {current && store && (
        <Records
          key={`${current.name}/${store.name}`}
          profile={profile}
          origin={origin}
          db={current}
          store={store}
          onChanged={() => void load()}
        />
      )}
    </section>
  );
}

function Records({ profile, origin, db, store, onChanged }: { profile: Profile; origin: string; db: Database; store: Database["stores"][number]; onChanged: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<{ total: number; records: IdbRecord[] } | null>(null);
  const [editing, setEditing] = useState<{ key: string; value: string; isNew: boolean } | null>(null);
  const load = useCallback(async () => {
    try {
      setData(await storageApi.idbRead(profile.id, origin, db.name, store.name, offset, PAGE));
    } catch (e) {
      toast("error", errorText(e));
    }
  }, [profile.id, origin, db.name, store.name, offset, toast]);
  useEffect(() => void load(), [load]);

  const write = async (change: { put?: IdbRecord[]; delete?: unknown[]; clear?: boolean; deleteDatabase?: boolean }) => {
    try {
      await storageApi.idbWrite(profile.id, origin, db.name, { store: store.name, ...change });
      await load();
      onChanged();
      return true;
    } catch (e) {
      toast("error", errorText(e));
      return false;
    }
  };

  const inline = store.keyPath !== null;
  return (
    <div className="mt-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted">
        <span>
          {t("cookies.storage.keyPath")}: <span className="font-mono">{store.keyPath === null ? t("cookies.storage.outOfLine") : JSON.stringify(store.keyPath)}</span>
          {store.autoIncrement && ` · ${t("cookies.storage.autoIncrement")}`}
          {store.indexes.length > 0 && ` · ${t("cookies.storage.indexes")}: ${store.indexes.map((i) => i.name).join(", ")}`}
        </span>
        <span className="ml-auto" />
        <Button size="sm" onClick={() => setEditing({ key: "", value: "{\n  \n}", isNew: true })}>
          <Plus size={14} />
          {t("common.add")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!data?.total}
          onClick={async () => {
            if (await askConfirm(t("cookies.storage.clearStore", { name: store.name }), undefined, { danger: true, confirmLabel: t("common.delete") })) await write({ clear: true });
          }}
        >
          <Trash2 size={14} />
          {t("cookies.storage.clearAll")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={async () => {
            if (await askConfirm(t("cookies.storage.deleteDb", { name: db.name }), t("cookies.storage.deleteDbHint"), { danger: true, confirmLabel: t("common.delete") }))
              await write({ deleteDatabase: true });
          }}
        >
          <Trash2 size={14} />
          {t("cookies.storage.deleteDbButton")}
        </Button>
      </div>
      <table className="w-full table-fixed rounded-lg border border-line text-sm">
        <tbody>
          {data?.records.map((r, i) => (
            <tr key={i} className="group border-b border-line/60 last:border-b-0 hover:bg-panel-2/50">
              <td className="w-1/5 truncate px-3 py-1.5 font-mono text-xs">{preview(r.key)}</td>
              <td className="truncate px-2 py-1.5 font-mono text-xs text-muted">{preview(r.value)}</td>
              <td className="w-20 px-2 py-1.5 text-right whitespace-nowrap">
                <IconButton
                  label={t("common.edit")}
                  className="h-6 w-6 opacity-0 group-hover:opacity-100"
                  onClick={() => setEditing({ key: JSON.stringify(r.key), value: JSON.stringify(r.value, null, 2), isNew: false })}
                >
                  <Pencil size={13} />
                </IconButton>
                <IconButton label={t("common.delete")} className="h-6 w-6 opacity-0 group-hover:opacity-100" onClick={() => void write({ delete: [r.key] })}>
                  <Trash2 size={13} />
                </IconButton>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {data && data.total > PAGE && (
        <div className="mt-2 flex items-center justify-end gap-2 text-xs text-muted">
          <span>
            {offset + 1}–{Math.min(offset + PAGE, data.total)} / {data.total}
          </span>
          <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            ‹
          </Button>
          <Button size="sm" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>
            ›
          </Button>
        </div>
      )}
      {editing && (
        <Dialog
          open
          onClose={() => setEditing(null)}
          width="max-w-2xl"
          title={editing.isNew ? t("cookies.storage.addRecord") : t("cookies.storage.editRecord", { key: editing.key })}
          footer={
            <>
              <Button onClick={() => setEditing(null)}>{t("common.cancel")}</Button>
              <Button
                variant="primary"
                onClick={async () => {
                  let value: unknown;
                  let key: unknown;
                  try {
                    value = JSON.parse(editing.value);
                    key = inline || !editing.key.trim() ? undefined : JSON.parse(editing.key);
                  } catch (e) {
                    toast("error", t("cookies.storage.jsonBad", { error: e instanceof Error ? e.message : "" }));
                    return;
                  }
                  if (await write({ put: [{ key, value }] })) setEditing(null);
                }}
              >
                {t("common.save")}
              </Button>
            </>
          }
        >
          <div className="space-y-3">
            {!inline && (
              <label className="block space-y-1">
                <span className="text-xs text-muted">{t("cookies.storage.keyJson")}</span>
                <Input className="w-full font-mono" disabled={!editing.isNew} value={editing.key} placeholder='"my-key"' onChange={(e) => setEditing({ ...editing, key: e.target.value })} />
              </label>
            )}
            <Textarea className="h-72 w-full font-mono text-xs" value={editing.value} onChange={(e) => setEditing({ ...editing, value: e.target.value })} />
            <div className="text-xs text-muted">{t("cookies.storage.tagsHint")}</div>
            <JsonHint text={editing.value} />
          </div>
        </Dialog>
      )}
    </div>
  );
}
