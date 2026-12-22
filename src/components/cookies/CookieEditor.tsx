/**
 * One profile's cookies (64 to 67): grouped by site, searchable, with their
 * expiry shown; added, changed, deleted, imported, exported and copied to
 * other profiles. An open profile is changed in its browser at once; a
 * closed one in its data folder.
 */
import { open as openFile, save as saveFile } from "@tauri-apps/plugin-dialog";
import {
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  FileUp,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm } from "@/components/Prompt";
import { Badge, Button, Checkbox, cx, Dialog, IconButton, Input, MenuButton, Segmented, Select, Textarea } from "@/components/ui";
import {
  bareDomain,
  type Cookie,
  type CookieFormat,
  type CookieKey,
  type CookieStatus,
  cookiesApi,
  dateOf,
  keyOf,
  relative,
  type SameSite,
  statusOf,
} from "@/lib/cookies";
import { errorText, type Profile } from "@/lib/profiles";
import { proxiesApi } from "@/lib/proxies";
import { useApp } from "@/lib/store";
import { ProfileMultiPicker } from "./ProfilePickers";

type Filter = "all" | CookieStatus;

const STATUS_COLOR: Record<CookieStatus, string> = {
  valid: "#10b981",
  soon: "#f59e0b",
  expired: "#ef4444",
  session: "#64748b",
};

export function StatusBadge({ c }: { c: Cookie }) {
  const { t } = useTranslation();
  const s = statusOf(c);
  const when = c.expires > 0 ? `${dateOf(c.expires)} (${relative(c.expires)})` : t("cookies.status.sessionHint");
  return (
    <Badge color={STATUS_COLOR[s]} title={when}>
      {s === "session" ? (c.queued ? t("cookies.status.queued") : t("cookies.status.session")) : s === "expired" ? t("cookies.status.expired") : relative(c.expires)}
    </Badge>
  );
}

export function CookieEditor({ profile }: { profile: Profile }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [list, setList] = useState<Cookie[] | null>(null);
  const [live, setLive] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<Cookie | "new" | null>(null);
  const [importing, setImporting] = useState(false);
  const [copying, setCopying] = useState<Cookie[] | null>(null);
  const state = profile.run?.state ?? null;
  const busy = state === "starting" || state === "closing";

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await cookiesApi.list(profile.id, true);
      setList(r.cookies);
      setLive(r.live);
      setError(null);
      if (r.warnings.length) toast("info", t(`cookies.warn.${r.warnings[0]}`, { defaultValue: r.warnings[0] }));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [profile.id, t, toast]);

  // Again when the profile opens or closes: the cookies then live elsewhere.
  useEffect(() => {
    setSelected(new Set());
    if (!busy) void load();
  }, [load, busy, state === "running"]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (list ?? [])
      .filter((c) => filter === "all" || statusOf(c) === filter)
      .filter((c) => !q || c.domain.toLowerCase().includes(q) || c.name.toLowerCase().includes(q) || c.value.toLowerCase().includes(q));
  }, [list, query, filter]);

  const byDomain = useMemo(() => {
    const m = new Map<string, Cookie[]>();
    for (const c of shown) {
      const d = bareDomain(c.domain);
      const l = m.get(d) ?? [];
      l.push(c);
      m.set(d, l);
    }
    for (const l of m.values()) l.sort((a, b) => a.name.localeCompare(b.name));
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [shown]);

  // Many sites: start folded, so the list stays readable.
  useEffect(() => {
    if (byDomain.length > 40) setCollapsed(new Set(byDomain.map(([d]) => d)));
    // only when a new list arrives
  }, [list]); // eslint-disable-line react-hooks/exhaustive-deps

  const counts = useMemo(() => {
    const c = { all: 0, valid: 0, soon: 0, expired: 0, session: 0 } as Record<Filter, number>;
    for (const x of list ?? []) {
      c.all++;
      c[statusOf(x)]++;
    }
    return c;
  }, [list]);

  const selectedCookies = (list ?? []).filter((c) => selected.has(keyOf(c)));

  const change = async (run: () => Promise<{ set: number; removed: number; failed: number; queued: number }>, done?: (r: { set: number; removed: number; failed: number; queued: number }) => string) => {
    try {
      const r = await run();
      if (done) toast(r.failed ? "error" : "success", done(r));
      if (r.failed) toast("error", t("cookies.failed", { count: r.failed }));
      setSelected(new Set());
      await load();
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const removeCookies = async (cookies: CookieKey[]) => {
    if (!cookies.length) return;
    if (!(await askConfirm(t("cookies.deleteTitle", { count: cookies.length }), undefined, { danger: true, confirmLabel: t("common.delete") }))) return;
    await change(
      () => cookiesApi.write(profile.id, { remove: cookies.map(({ name, domain, path }) => ({ name, domain, path })) }),
      (r) => t("cookies.deleted", { count: r.removed }),
    );
  };

  const clear = async (what: "all" | "expired" | string[]) => {
    const n = what === "all" ? counts.all : what === "expired" ? counts.expired : (list ?? []).filter((c) => what.includes(bareDomain(c.domain))).length;
    if (!n) return;
    const title = what === "all" ? t("cookies.clearAllTitle") : what === "expired" ? t("cookies.clearExpiredTitle", { count: n }) : t("cookies.clearDomainTitle", { domain: what.join(", "), count: n });
    if (!(await askConfirm(title, undefined, { danger: true, confirmLabel: t("common.delete") }))) return;
    await change(() => cookiesApi.write(profile.id, { clear: what }), (r) => t("cookies.deleted", { count: r.removed }));
  };

  const exportTo = async (cookies: Cookie[] | null, how: "copy" | "file", format: CookieFormat) => {
    const items = cookies ?? shown;
    try {
      if (how === "copy") {
        const { text } = await cookiesApi.format(items, format);
        await navigator.clipboard.writeText(text);
        toast("success", t("cookies.copiedText", { count: items.length }));
      } else {
        const ext = format === "netscape" ? "txt" : "json";
        const path = await saveFile({ defaultPath: `${profile.name}.${ext}`, filters: [{ name: format === "netscape" ? "cookies.txt" : "JSON", extensions: [ext] }] });
        if (!path) return;
        const n = await cookiesApi.exportFile(profile.id, items, format, path);
        toast("success", t("cookies.exported", { count: n }));
      }
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const exportItems = (cookies: Cookie[] | null) => [
    { label: t("cookies.copyJson"), icon: <Copy size={14} />, onSelect: () => void exportTo(cookies, "copy", "json") },
    { label: t("cookies.copyNetscape"), icon: <Copy size={14} />, onSelect: () => void exportTo(cookies, "copy", "netscape") },
    { separator: true },
    { label: t("cookies.saveJson"), icon: <Download size={14} />, onSelect: () => void exportTo(cookies, "file", "json") },
    { label: t("cookies.saveNetscape"), icon: <Download size={14} />, onSelect: () => void exportTo(cookies, "file", "netscape") },
  ];

  const allShown = shown.length > 0 && shown.every((c) => selected.has(keyOf(c)));
  const setMany = (cookies: Cookie[], on: boolean) =>
    setSelected((s) => {
      const n = new Set(s);
      for (const c of cookies) on ? n.add(keyOf(c)) : n.delete(keyOf(c));
      return n;
    });

  return (
    <div className="relative flex min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <div className="mr-auto min-w-0">
          <div className="truncate text-sm font-semibold">{profile.name}</div>
          <div className="text-xs text-muted">{busy ? t("cookies.where.busy") : live ? t("cookies.where.live") : t("cookies.where.disk")}</div>
        </div>
        <Button size="sm" variant="ghost" disabled={loading || busy} onClick={() => void load()}>
          <RefreshCw size={14} className={cx(loading && "animate-spin")} />
          {t("common.refresh")}
        </Button>
        <MenuButton items={exportItems(null)} className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 text-xs font-medium hover:bg-panel-2" label={t("cookies.export")}>
          <Download size={14} />
          {t("cookies.export")}
        </MenuButton>
        <Button size="sm" disabled={busy} onClick={() => setImporting(true)}>
          <Upload size={14} />
          {t("cookies.import")}
        </Button>
        <Button size="sm" disabled={!list?.length || busy} onClick={() => setCopying(shown)}>
          <Copy size={14} />
          {t("cookies.copyTo")}
        </Button>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => setEditing("new")}>
          <Plus size={14} />
          {t("cookies.add")}
        </Button>
        <MenuButton
          label={t("common.more")}
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-panel-2"
          items={[
            { label: t("cookies.clearExpired", { count: counts.expired }), icon: <Trash2 size={14} />, disabled: !counts.expired || busy, onSelect: () => void clear("expired") },
            { label: t("cookies.clearAll"), icon: <Trash2 size={14} />, danger: true, disabled: !counts.all || busy, onSelect: () => void clear("all") },
          ]}
        >
          <MoreHorizontal size={16} />
        </MenuButton>
      </div>
      <div className="flex items-center gap-2 border-b border-line px-4 py-2">
        <div className="relative flex-1">
          <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
          <Input className="w-full pl-8" placeholder={t("cookies.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <Select<Filter>
          value={filter}
          onChange={setFilter}
          label={t("cookies.filter")}
          options={(["all", "valid", "soon", "expired", "session"] as Filter[]).map((f) => ({ value: f, label: `${t(`cookies.filters.${f}`)} (${counts[f]})` }))}
        />
      </div>
      {error ? (
        <div className="m-4 rounded-lg border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{error}</div>
      ) : list && !list.length ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-muted">
          <div>{t("cookies.empty")}</div>
          <Button size="sm" onClick={() => setImporting(true)}>
            <Upload size={14} />
            {t("cookies.import")}
          </Button>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="mb-16 w-full table-fixed text-sm">
            <thead className="sticky top-0 z-10 bg-panel text-left text-xs text-muted">
              <tr className="border-b border-line">
                <th className="w-9 px-3 py-2">
                  <Checkbox checked={allShown} indeterminate={selected.size > 0} onChange={(v) => setMany(shown, v)} />
                </th>
                <th className="w-[22%] px-2 py-2 font-medium">{t("cookies.col.name")}</th>
                <th className="px-2 py-2 font-medium">{t("cookies.col.value")}</th>
                <th className="w-24 px-2 py-2 font-medium">{t("cookies.col.path")}</th>
                <th className="w-36 px-2 py-2 font-medium">{t("cookies.col.expires")}</th>
                <th className="w-28 px-2 py-2 font-medium">{t("cookies.col.flags")}</th>
                <th className="w-16 px-2 py-2" />
              </tr>
            </thead>
            <tbody>
              {byDomain.map(([domain, cookies]) => {
                const folded = collapsed.has(domain);
                const allIn = cookies.every((c) => selected.has(keyOf(c)));
                return (
                  <DomainRows
                    key={domain}
                    domain={domain}
                    cookies={cookies}
                    folded={folded}
                    allIn={allIn}
                    someIn={cookies.some((c) => selected.has(keyOf(c)))}
                    selected={selected}
                    onFold={() =>
                      setCollapsed((s) => {
                        const n = new Set(s);
                        folded ? n.delete(domain) : n.add(domain);
                        return n;
                      })
                    }
                    onSelectAll={(v) => setMany(cookies, v)}
                    onSelect={(c, v) => setMany([c], v)}
                    onEdit={setEditing}
                    onDelete={(c) => void removeCookies([c])}
                    onClearDomain={() => void clear([domain])}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {selected.size > 0 && (
        <div className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2 shadow-xl">
          <span className="px-1 text-sm">{t("cookies.selected", { count: selected.size })}</span>
          <MenuButton items={exportItems(selectedCookies)} className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 text-xs font-medium hover:bg-panel-2" label={t("cookies.export")}>
            <Download size={14} />
            {t("cookies.export")}
          </MenuButton>
          <Button size="sm" onClick={() => setCopying(selectedCookies)}>
            <Copy size={14} />
            {t("cookies.copyTo")}
          </Button>
          <Button size="sm" variant="danger" disabled={busy} onClick={() => void removeCookies(selectedCookies)}>
            <Trash2 size={14} />
            {t("common.delete")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            {t("common.cancel")}
          </Button>
        </div>
      )}
      {editing && (
        <CookieDialog
          cookie={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSave={async (c, original) => {
            const remove = original && keyOf(original) !== keyOf(c) ? [original] : [];
            await change(() => cookiesApi.write(profile.id, { set: [c], remove }));
            setEditing(null);
          }}
        />
      )}
      {importing && <ImportDialog profile={profile} onClose={() => setImporting(false)} onDone={() => void load()} />}
      {copying && <CopyDialog profile={profile} cookies={copying} onClose={() => setCopying(null)} />}
    </div>
  );
}

function DomainRows({
  domain,
  cookies,
  folded,
  allIn,
  someIn,
  selected,
  onFold,
  onSelectAll,
  onSelect,
  onEdit,
  onDelete,
  onClearDomain,
}: {
  domain: string;
  cookies: Cookie[];
  folded: boolean;
  allIn: boolean;
  someIn: boolean;
  selected: Set<string>;
  onFold: () => void;
  onSelectAll: (v: boolean) => void;
  onSelect: (c: Cookie, v: boolean) => void;
  onEdit: (c: Cookie) => void;
  onDelete: (c: Cookie) => void;
  onClearDomain: () => void;
}) {
  const { t } = useTranslation();
  const expired = cookies.filter((c) => statusOf(c) === "expired").length;
  return (
    <>
      <tr className="group border-b border-line/60 bg-panel-2/40">
        <td className="px-3 py-1.5">
          <Checkbox checked={allIn} indeterminate={someIn} onChange={onSelectAll} />
        </td>
        <td colSpan={5} className="px-2 py-1.5">
          <button type="button" className="inline-flex items-center gap-1.5 font-medium" onClick={onFold}>
            {folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            {domain}
            <span className="text-xs font-normal text-muted">
              {t("cookies.count", { count: cookies.length })}
              {expired > 0 && ` · ${t("cookies.expiredCount", { count: expired })}`}
            </span>
          </button>
        </td>
        <td className="px-2 py-1.5 text-right">
          <IconButton label={t("cookies.clearDomain")} className="h-6 w-6 opacity-0 group-hover:opacity-100" onClick={onClearDomain}>
            <Trash2 size={13} />
          </IconButton>
        </td>
      </tr>
      {!folded &&
        cookies.map((c) => (
          <tr
            key={keyOf(c)}
            className={cx("group border-b border-line/40 hover:bg-panel-2/60", selected.has(keyOf(c)) && "bg-accent/5")}
            onDoubleClick={() => onEdit(c)}
          >
            <td className="px-3 py-1.5">
              <Checkbox checked={selected.has(keyOf(c))} onChange={(v) => onSelect(c, v)} />
            </td>
            <td className="truncate px-2 py-1.5 pl-6 font-medium" title={c.domain.startsWith(".") ? `${c.name} · ${c.domain}` : c.name}>
              {c.name || <span className="text-muted italic">{t("cookies.noName")}</span>}
            </td>
            <td className="truncate px-2 py-1.5 font-mono text-xs text-muted" title={c.value.length > 300 ? `${c.value.slice(0, 300)}…` : c.value}>
              {c.value}
            </td>
            <td className="truncate px-2 py-1.5 font-mono text-xs text-muted">{c.path}</td>
            <td className="px-2 py-1.5">
              <StatusBadge c={c} />
            </td>
            <td className="px-2 py-1.5">
              <div className="flex gap-1">
                {c.secure && <Badge title={t("cookies.secure")}>S</Badge>}
                {c.httpOnly && <Badge title={t("cookies.httpOnly")}>H</Badge>}
                <Badge title="SameSite">{c.sameSite}</Badge>
              </div>
            </td>
            <td className="px-2 py-1.5 text-right whitespace-nowrap">
              <IconButton label={t("common.edit")} className="h-6 w-6 opacity-0 group-hover:opacity-100" onClick={() => onEdit(c)}>
                <Pencil size={13} />
              </IconButton>
              <IconButton label={t("common.delete")} className="h-6 w-6 opacity-0 group-hover:opacity-100" onClick={() => onDelete(c)}>
                <Trash2 size={13} />
              </IconButton>
            </td>
          </tr>
        ))}
    </>
  );
}

/* ------------------------------------------------------------ edit */

function toLocalInput(seconds: number): string {
  const d = new Date(seconds * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function CookieDialog({ cookie, onClose, onSave }: { cookie: Cookie | null; onClose: () => void; onSave: (c: Cookie, original: Cookie | null) => Promise<void> }) {
  const { t } = useTranslation();
  const inYear = Math.floor(Date.now() / 1000) + 365 * 86400;
  const [c, setC] = useState<Cookie>(
    cookie ?? { name: "", value: "", domain: "", path: "/", expires: inYear, httpOnly: false, secure: true, sameSite: "Lax" },
  );
  const [saving, setSaving] = useState(false);
  const patch = (p: Partial<Cookie>) => setC((x) => ({ ...x, ...p }));
  const session = c.expires <= 0;
  const domainOk = /^\.?[a-z0-9.-]+$|^\[[0-9a-f:]+\]$/i.test(c.domain.trim());
  const save = async () => {
    setSaving(true);
    try {
      await onSave({ ...c, domain: c.domain.trim().toLowerCase(), path: c.path.trim() || "/" }, cookie);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={cookie ? t("cookies.editTitle") : t("cookies.addTitle")}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={saving || !domainOk} onClick={() => void save()}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1 text-sm">
            <span className="text-xs text-muted">{t("cookies.col.name")}</span>
            <Input className="w-full font-mono" value={c.name} onChange={(e) => patch({ name: e.target.value })} autoFocus={!cookie} />
          </label>
          <label className="space-y-1 text-sm">
            <span className="text-xs text-muted">{t("cookies.col.domain")}</span>
            <Input className="w-full font-mono" placeholder=".example.com" value={c.domain} onChange={(e) => patch({ domain: e.target.value })} />
          </label>
        </div>
        <div className="text-xs text-muted">{t("cookies.domainHint")}</div>
        <label className="block space-y-1 text-sm">
          <span className="text-xs text-muted">{t("cookies.col.value")}</span>
          <Textarea className="w-full font-mono text-xs" rows={4} value={c.value} onChange={(e) => patch({ value: e.target.value })} />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1 text-sm">
            <span className="text-xs text-muted">{t("cookies.col.path")}</span>
            <Input className="w-full font-mono" value={c.path} onChange={(e) => patch({ path: e.target.value })} />
          </label>
          <label className="space-y-1 text-sm">
            <span className="text-xs text-muted">SameSite</span>
            <Select<SameSite>
              className="w-full"
              value={c.sameSite}
              onChange={(v) => patch({ sameSite: v, secure: v === "None" ? true : c.secure })}
              options={[
                { value: "Lax", label: "Lax" },
                { value: "Strict", label: "Strict" },
                { value: "None", label: "None" },
              ]}
            />
          </label>
        </div>
        <div className="space-y-1.5">
          <span className="text-xs text-muted">{t("cookies.col.expires")}</span>
          <div className="flex items-center gap-2">
            <Segmented<"date" | "session">
              value={session ? "session" : "date"}
              onChange={(v) => patch({ expires: v === "session" ? -1 : inYear })}
              options={[
                { value: "date", label: t("cookies.until") },
                { value: "session", label: t("cookies.status.session") },
              ]}
            />
            {!session && (
              <Input
                type="datetime-local"
                value={toLocalInput(c.expires)}
                onChange={(e) => {
                  const ms = new Date(e.target.value).getTime();
                  if (Number.isFinite(ms)) patch({ expires: Math.floor(ms / 1000) });
                }}
              />
            )}
          </div>
          {session && <div className="text-xs text-muted">{t("cookies.sessionHint")}</div>}
          {!session && c.expires > Date.now() / 1000 + 400 * 86400 && <div className="text-xs text-muted">{t("cookies.maxLifetimeHint")}</div>}
        </div>
        <div className="flex gap-5">
          <Checkbox checked={c.secure} onChange={(v) => patch({ secure: v })} label={t("cookies.secure")} />
          <Checkbox checked={c.httpOnly} onChange={(v) => patch({ httpOnly: v })} label={t("cookies.httpOnly")} />
        </div>
        {/* The engine saves it as Lax: forcing Secure would hide it from an http site. */}
        {c.sameSite === "None" && !c.secure && <div className="text-xs text-warning">{t("cookies.noneNeedsSecure")}</div>}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------ import */

function ImportDialog({ profile, onClose, onDone }: { profile: Profile; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [text, setText] = useState("");
  const [parsed, setParsed] = useState<Cookie[] | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [replace, setReplace] = useState(false);
  const [others, setOthers] = useState<string[]>([]);
  const [alsoOthers, setAlsoOthers] = useState(false);
  const [working, setWorking] = useState(false);

  useEffect(() => {
    if (!text.trim()) {
      setParsed(null);
      setParseError(null);
      return;
    }
    const timer = window.setTimeout(() => {
      cookiesApi
        .parse(text)
        .then((c) => {
          setParsed(c);
          setParseError(null);
        })
        .catch((e) => {
          setParsed(null);
          setParseError(errorText(e));
        });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [text]);

  const domains = useMemo(() => [...new Set((parsed ?? []).map((c) => bareDomain(c.domain)))].sort(), [parsed]);

  const fromFile = async () => {
    const path = await openFile({ multiple: false, filters: [{ name: "Cookies", extensions: ["json", "txt"] }] });
    if (typeof path !== "string") return;
    try {
      setText(await proxiesApi.readFile(path));
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const run = async () => {
    if (!parsed?.length) return;
    setWorking(true);
    const targets = [profile.id, ...(alsoOthers ? others : [])];
    let ok = 0;
    let added = 0;
    for (const id of targets) {
      try {
        const r = await cookiesApi.write(id, { set: parsed, clear: replace ? domains : null });
        ok++;
        added += r.set;
      } catch (e) {
        toast("error", errorText(e));
      }
    }
    setWorking(false);
    if (ok) {
      toast("success", targets.length > 1 ? t("cookies.importedMany", { count: parsed.length, profiles: ok }) : t("cookies.imported", { count: added }));
      onDone();
      onClose();
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-2xl"
      title={t("cookies.importTitle", { name: profile.name })}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={!parsed?.length || working || (alsoOthers && !others.length)} onClick={() => void run()}>
            {t("cookies.importRun", { count: parsed?.length ?? 0 })}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="text-xs text-muted">{t("cookies.importHelp")}</div>
        <Textarea
          className="h-48 w-full font-mono text-xs"
          placeholder={'[{"domain": ".example.com", "name": "sid", "value": "…", "expirationDate": 1830000000}]'}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => void fromFile()}>
            <FileUp size={14} />
            {t("cookies.fromFile")}
          </Button>
          <Button
            size="sm"
            onClick={() =>
              void navigator.clipboard
                .readText()
                .then(setText)
                .catch(() => undefined)
            }
          >
            <ClipboardPaste size={14} />
            {t("cookies.fromClipboard")}
          </Button>
          <span className="ml-auto text-xs">
            {parseError ? (
              <span className="text-danger">{parseError.replace(/^\[\w+\]\s*/, "")}</span>
            ) : parsed ? (
              <span className="text-muted">{t("cookies.parsed", { count: parsed.length, domains: domains.length })}</span>
            ) : null}
          </span>
        </div>
        <div className="flex flex-col items-start gap-2">
          <Checkbox checked={replace} onChange={setReplace} label={t("cookies.replaceDomains")} />
          <Checkbox checked={alsoOthers} onChange={setAlsoOthers} label={t("cookies.alsoOthers")} />
        </div>
        {alsoOthers && <ProfileMultiPicker value={others} onChange={setOthers} exclude={profile.id} />}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------ copy */

function CopyDialog({ profile, cookies, onClose }: { profile: Profile; cookies: Cookie[]; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [targets, setTargets] = useState<string[]>([]);
  const [replace, setReplace] = useState(false);
  const [working, setWorking] = useState(false);
  const domains = [...new Set(cookies.map((c) => bareDomain(c.domain)))];
  const run = async () => {
    setWorking(true);
    try {
      const r = await cookiesApi.copy({ from: profile.id, to: targets, cookies: cookies.map(({ name, domain, path }) => ({ name, domain, path })), replace });
      const bad = r.results.filter((x) => !x.ok);
      for (const b of bad.slice(0, 3)) toast("error", b.error ?? "");
      if (r.results.length > bad.length) toast("success", t("cookies.copied", { count: r.count, profiles: r.results.length - bad.length }));
      if (!bad.length) onClose();
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setWorking(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-xl"
      title={t("cookies.copyTitle", { count: cookies.length })}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={!targets.length || working} onClick={() => void run()}>
            {t("cookies.copyRun", { count: targets.length })}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="text-xs text-muted">
          {t("cookies.copyFrom", { name: profile.name, domains: domains.length > 4 ? `${domains.slice(0, 4).join(", ")}…` : domains.join(", ") })}
        </div>
        <ProfileMultiPicker value={targets} onChange={setTargets} exclude={profile.id} />
        <Checkbox checked={replace} onChange={setReplace} label={t("cookies.replaceDomains")} />
      </div>
    </Dialog>
  );
}
