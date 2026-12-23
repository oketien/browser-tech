/**
 * The proxy library (53 to 57): saved proxies, imported in bulk, checked,
 * grouped, and handed out to profiles.
 */
import { open as openFile, save as saveFile } from "@tauri-apps/plugin-dialog";
import {
  Activity,
  Copy,
  Download,
  FolderInput,
  MoreHorizontal,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  Users,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { locale } from "@/lib/i18n";
import { AssignProxiesDialog } from "@/components/proxies/AssignProxiesDialog";
import { ProxyEditDialog } from "@/components/proxies/ProxyEditDialog";
import { askConfirm, askText } from "@/components/Prompt";
import { Badge, Button, Checkbox, cx, Dialog, EmptyState, IconButton, Input, MenuButton, PageHeader, Select, Textarea } from "@/components/ui";
import { errorMessage } from "@/lib/ipc";
import { flag, groupsOf, type ProxyEntry, proxiesApi, proxyAddress, useProxies, wireProxies } from "@/lib/proxies";
import { useApp } from "@/lib/store";

type StatusFilter = "all" | "alive" | "dead" | "unchecked";

export function ProxiesPage() {
  const { t } = useTranslation();
  const { list, loaded, refresh, check, checking, progress } = useProxies();
  const toast = useApp((s) => s.toast);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusFilter>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<ProxyEntry | "new" | null>(null);
  const [importing, setImporting] = useState(false);
  const [assigning, setAssigning] = useState<string[] | null>(null);

  useEffect(() => {
    wireProxies();
    void refresh();
  }, [refresh]);

  const groups = useMemo(() => groupsOf(list), [list]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return list
      .filter((p) => group === null || p.group === group)
      .filter((p) =>
        status === "all" ? true : status === "unchecked" ? !p.check : status === "alive" ? p.check?.ok === true : p.check?.ok === false,
      )
      .filter(
        (p) =>
          !q ||
          [p.name, p.host, String(p.port), p.username, p.group, p.check?.ip ?? "", p.check?.country ?? "", p.check?.isp ?? "", p.tags.join(" ")]
            .join(" ")
            .toLowerCase()
            .includes(q),
      )
      .sort((a, b) => a.order - b.order);
  }, [list, query, group, status]);

  // Selection only of what is shown.
  useEffect(() => {
    const ids = new Set(shown.map((p) => p.id));
    setSelected((s) => {
      const next = new Set([...s].filter((id) => ids.has(id)));
      return next.size === s.size ? s : next;
    });
  }, [shown]);

  const sel = [...selected];
  const all = shown.length > 0 && selected.size === shown.length;
  const alive = list.filter((p) => p.check?.ok).length;
  const dead = list.filter((p) => p.check && !p.check.ok).length;

  const remove = async (ids: string[]) => {
    const used = list.filter((p) => ids.includes(p.id)).reduce((n, p) => n + p.uses, 0);
    if (!(await askConfirm(t("proxies.deleteTitle", { count: ids.length }), used ? t("proxies.deleteUsed", { count: used }) : undefined, { danger: true, confirmLabel: t("common.delete") })))
      return;
    try {
      await proxiesApi.remove(ids);
      setSelected(new Set());
    } catch (e) {
      toast("error", errorMessage(e));
    }
  };

  const moveTo = async (ids: string[]) => {
    const name = await askText(t("proxies.moveTitle"), { placeholder: t("proxies.groupPlaceholder"), initial: group ?? "" });
    if (name === null) return;
    await proxiesApi.setGroup(ids, name).catch((e) => toast("error", errorMessage(e)));
  };

  const exportTo = async (ids: string[], how: "copy" | "file", format: "url" | "colon") => {
    // A WireGuard config is a whole file, not a line: those stay out of a list.
    const vpns = list.filter((p) => (!ids.length || ids.includes(p.id)) && (p.kind === "wireguard" || p.kind === "amneziawg")).length;
    if (vpns) toast("info", t("proxies.vpnNotExported", { count: vpns }));
    try {
      if (how === "copy") {
        const text = await proxiesApi.export(ids, format);
        await navigator.clipboard.writeText(text);
        toast("success", t("proxies.copied", { count: text ? text.split("\n").length : 0 }));
      } else {
        const path = await saveFile({ defaultPath: "proxies.txt", filters: [{ name: "Text", extensions: ["txt"] }] });
        if (!path) return;
        const n = await proxiesApi.exportFile(ids, format, path);
        toast("success", t("proxies.exported", { count: n }));
      }
    } catch (e) {
      toast("error", errorMessage(e));
    }
  };

  const exportItems = (ids: string[]) => [
    { label: t("proxies.copyUrl"), icon: <Copy size={14} />, onSelect: () => void exportTo(ids, "copy", "url") },
    { label: t("proxies.copyColon"), icon: <Copy size={14} />, onSelect: () => void exportTo(ids, "copy", "colon") },
    { separator: true },
    { label: t("proxies.saveUrl"), icon: <Download size={14} />, onSelect: () => void exportTo(ids, "file", "url") },
    { label: t("proxies.saveColon"), icon: <Download size={14} />, onSelect: () => void exportTo(ids, "file", "colon") },
  ];

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={t("nav.proxies")}
        actions={
          <>
            {progress && (
              <span className="text-xs text-muted">
                {t("proxies.checking", { done: progress.done, total: progress.total })}
              </span>
            )}
            <Button size="sm" disabled={!list.length || checking.size > 0} onClick={() => void check(shown.map((p) => p.id))}>
              <Activity size={14} />
              {t("proxies.checkShown")}
            </Button>
            <MenuButton items={exportItems([])} className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 text-xs font-medium hover:bg-panel-2" label={t("proxies.export")}>
              <Download size={14} />
              {t("proxies.export")}
            </MenuButton>
            <Button size="sm" onClick={() => setImporting(true)}>
              <Upload size={14} />
              {t("proxies.import")}
            </Button>
            <Button size="sm" variant="primary" onClick={() => setEditing("new")}>
              <Plus size={14} />
              {t("proxies.add")}
            </Button>
          </>
        }
      />
      {loaded && !list.length ? (
        <EmptyState
          icon={<Network size={26} />}
          title={t("proxies.emptyTitle")}
          body={t("proxies.emptyBody")}
          action={
            <div className="flex gap-2">
              <Button onClick={() => setImporting(true)}>
                <Upload size={14} />
                {t("proxies.import")}
              </Button>
              <Button variant="primary" onClick={() => setEditing("new")}>
                <Plus size={14} />
                {t("proxies.add")}
              </Button>
            </div>
          }
        />
      ) : (
        <div className="flex min-h-0 flex-1">
          <aside className="w-52 shrink-0 space-y-0.5 overflow-y-auto border-r border-line p-3">
            <GroupItem label={t("proxies.allGroups")} count={list.length} active={group === null} onClick={() => setGroup(null)} />
            <GroupItem label={t("proxies.noGroup")} count={list.filter((p) => !p.group).length} active={group === ""} onClick={() => setGroup("")} />
            {groups.length > 0 && <div className="mx-2 my-2 h-px bg-line" />}
            {groups.map((g) => (
              <GroupItem key={g} label={g} count={list.filter((p) => p.group === g).length} active={group === g} onClick={() => setGroup(g)} />
            ))}
            <div className="mx-2 my-3 h-px bg-line" />
            <div className="space-y-1 px-2 text-xs text-muted">
              <div className="flex justify-between">
                <span>{t("proxies.alive")}</span>
                <span className="text-success">{alive}</span>
              </div>
              <div className="flex justify-between">
                <span>{t("proxies.dead")}</span>
                <span className="text-danger">{dead}</span>
              </div>
              <div className="flex justify-between">
                <span>{t("proxies.unchecked")}</span>
                <span>{list.length - alive - dead}</span>
              </div>
            </div>
          </aside>
          <div className="relative flex min-w-0 flex-1 flex-col">
            <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
              <div className="relative flex-1">
                <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
                <Input className="w-full pl-8" placeholder={t("proxies.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
              </div>
              <Select<StatusFilter>
                value={status}
                onChange={setStatus}
                label={t("proxies.status")}
                options={[
                  { value: "all", label: t("proxies.statusAll") },
                  { value: "alive", label: t("proxies.alive") },
                  { value: "dead", label: t("proxies.dead") },
                  { value: "unchecked", label: t("proxies.unchecked") },
                ]}
              />
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              <table className="mb-16 w-full text-sm">
                <thead className="sticky top-0 z-10 bg-panel text-left text-xs text-muted">
                  <tr className="border-b border-line">
                    <th className="w-9 px-3 py-2">
                      <Checkbox
                        checked={all}
                        indeterminate={selected.size > 0}
                        onChange={(v) => setSelected(v ? new Set(shown.map((p) => p.id)) : new Set())}
                      />
                    </th>
                    <th className="px-2 py-2 font-medium">{t("proxies.col.proxy")}</th>
                    <th className="px-2 py-2 font-medium">{t("proxies.col.status")}</th>
                    <th className="px-2 py-2 font-medium">{t("proxies.col.exit")}</th>
                    <th className="px-2 py-2 font-medium">{t("proxies.col.type")}</th>
                    <th className="px-2 py-2 font-medium">{t("proxies.col.udp")}</th>
                    <th className="px-2 py-2 font-medium">{t("proxies.col.group")}</th>
                    <th className="px-2 py-2 text-right font-medium">{t("proxies.col.uses")}</th>
                    <th className="w-20 px-2 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {shown.map((p) => (
                    <tr
                      key={p.id}
                      className={cx("border-b border-line/60 hover:bg-panel-2/60", selected.has(p.id) && "bg-accent/5")}
                      onDoubleClick={() => setEditing(p)}
                    >
                      <td className="px-3 py-2">
                        <Checkbox
                          checked={selected.has(p.id)}
                          onChange={(v) =>
                            setSelected((s) => {
                              const n = new Set(s);
                              if (v) n.add(p.id);
                              else n.delete(p.id);
                              return n;
                            })
                          }
                        />
                      </td>
                      <td className="max-w-72 px-2 py-2">
                        <div className="truncate font-medium">{p.name || proxyAddress(p)}</div>
                        <div className="truncate font-mono text-xs text-muted">
                          {p.name ? proxyAddress(p) : ""}
                          {p.username ? `${p.name ? " · " : ""}${p.username}` : ""}
                        </div>
                      </td>
                      <td className="px-2 py-2">
                        <Status p={p} busy={checking.has(p.id)} />
                      </td>
                      <td className="max-w-64 px-2 py-2">
                        {p.check?.ip ? (
                          <>
                            <div className="truncate">
                              <span className="mr-1">{flag(p.check.countryCode)}</span>
                              <span className="font-mono text-xs">{p.check.ip}</span>
                            </div>
                            <div className="truncate text-xs text-muted" title={p.check.isp ?? ""}>
                              {[p.check.city, p.check.country ?? p.check.countryCode].filter(Boolean).join(", ")}
                              {p.check.isp ? ` · ${p.check.isp}` : ""}
                            </div>
                          </>
                        ) : (
                          <span className="text-xs text-muted">—</span>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        {p.check?.ok && p.check.type !== "unknown" && (
                          <Badge color={p.check.type === "datacenter" ? "#f59e0b" : p.check.type === "mobile" ? "#0ea5e9" : "#10b981"}>
                            {t(`proxies.type.${p.check.type}`)}
                          </Badge>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        <Udp p={p} />
                      </td>
                      <td className="max-w-40 truncate px-2 py-2 text-muted">{p.group}</td>
                      <td className="px-2 py-2 text-right tabular-nums text-muted">{p.uses || ""}</td>
                      <td className="px-2 py-2">
                        <div className="flex justify-end">
                          <IconButton label={t("proxies.check")} disabled={checking.has(p.id)} onClick={() => void check([p.id])}>
                            <RefreshCw size={14} className={checking.has(p.id) ? "animate-spin" : ""} />
                          </IconButton>
                          <MenuButton
                            label={t("common.more")}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted hover:bg-panel-2 hover:text-fg"
                            items={[
                              { label: t("common.edit"), icon: <Pencil size={14} />, onSelect: () => setEditing(p) },
                              { label: t("proxies.assign"), icon: <Users size={14} />, onSelect: () => setAssigning([p.id]) },
                              { label: t("proxies.move"), icon: <FolderInput size={14} />, onSelect: () => void moveTo([p.id]) },
                              { label: t("proxies.copyUrl"), icon: <Copy size={14} />, onSelect: () => void exportTo([p.id], "copy", "url") },
                              { separator: true },
                              { label: t("common.delete"), icon: <Trash2 size={14} />, danger: true, onSelect: () => void remove([p.id]) },
                            ]}
                          >
                            <MoreHorizontal size={16} />
                          </MenuButton>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {loaded && list.length > 0 && !shown.length && <p className="p-6 text-center text-sm text-muted">{t("proxies.noMatch")}</p>}
            </div>
            {selected.size > 0 && (
              <div className="absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2 text-sm whitespace-nowrap shadow-xl">
                <span className="font-medium">{t("proxies.selected", { count: selected.size })}</span>
                <Button size="sm" disabled={checking.size > 0} onClick={() => void check(sel)}>
                  <Activity size={14} />
                  {t("proxies.check")}
                </Button>
                <Button size="sm" onClick={() => setAssigning(sel)}>
                  <Users size={14} />
                  {t("proxies.assign")}
                </Button>
                <Button size="sm" onClick={() => void moveTo(sel)}>
                  <FolderInput size={14} />
                  {t("proxies.move")}
                </Button>
                <MenuButton items={exportItems(sel)} className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 text-xs font-medium hover:bg-panel-2" label={t("proxies.export")}>
                  <Download size={14} />
                  {t("proxies.export")}
                </MenuButton>
                <Button size="sm" variant="danger" onClick={() => void remove(sel)}>
                  <Trash2 size={14} />
                  {t("common.delete")}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
      {editing && <ProxyEditDialog entry={editing === "new" ? null : editing} groups={groups} defaultGroup={group ?? ""} onClose={() => setEditing(null)} />}
      {importing && <ImportDialog groups={groups} defaultGroup={group ?? ""} onClose={() => setImporting(false)} />}
      {assigning && <AssignProxiesDialog proxyIds={assigning} onClose={() => setAssigning(null)} />}
    </div>
  );
}

function GroupItem({ label, count, active, onClick }: { label: string; count: number; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cx("flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-sm", active ? "bg-accent/10 text-accent" : "hover:bg-panel-2")}
    >
      <span className="flex-1 truncate">{label}</span>
      <span className="text-xs text-muted tabular-nums">{count}</span>
    </button>
  );
}

function Status({ p, busy }: { p: ProxyEntry; busy: boolean }) {
  const { t } = useTranslation();
  if (busy) return <span className="text-xs text-muted">{t("proxies.checkingOne")}</span>;
  if (!p.check) return <span className="text-xs text-muted">{t("proxies.unchecked")}</span>;
  const when = new Date(p.check.checkedAt).toLocaleString(locale());
  if (!p.check.ok)
    return (
      <span className="flex items-center gap-1.5 text-xs text-danger" title={`${p.check.error ?? ""}\n${when}`}>
        <span className="h-2 w-2 rounded-full bg-danger" />
        <span className="max-w-40 truncate">{p.check.error ?? t("proxies.dead")}</span>
      </span>
    );
  const ms = p.check.latencyMs ?? 0;
  return (
    <span className="flex items-center gap-1.5 text-xs" title={when}>
      <span className={cx("h-2 w-2 rounded-full", ms < 800 ? "bg-success" : ms < 2000 ? "bg-warning" : "bg-danger")} />
      <span className="tabular-nums">{t("proxies.ms", { ms })}</span>
    </span>
  );
}

/** Whether the last check found UDP through it, and the address UDP leaves from when it is not the exit IP. */
function Udp({ p }: { p: ProxyEntry }) {
  const { t } = useTranslation();
  const c = p.check;
  if (!c?.ok || c.udp === undefined || c.udp === null) return null;
  if (!c.udp)
    return (
      <span className="text-xs text-muted" title={c.udpError ?? ""}>
        {t("proxies.udp.noShort")}
      </span>
    );
  return (
    <span className="flex flex-col items-start" title={t("proxies.udp.webrtcAny")}>
      <Badge color="#10b981">UDP</Badge>
      {c.udpIp && c.udpIp !== c.ip && <span className="font-mono text-[11px] text-muted">{c.udpIp}</span>}
    </span>
  );
}

function ImportDialog({ groups, defaultGroup, onClose }: { groups: string[]; defaultGroup: string; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [text, setText] = useState("");
  const [kind, setKind] = useState("http");
  const [group, setGroup] = useState(defaultGroup);
  const [rotateUrl, setRotateUrl] = useState("");
  const [checkAfter, setCheckAfter] = useState(true);
  const [busy, setBusy] = useState(false);
  const [bad, setBad] = useState<{ line: number; text: string; error?: string }[]>([]);
  const [name, setName] = useState("");
  const vpn = /^\s*\[interface\]\s*$/im.test(text);
  const lines = vpn ? 1 : text.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#")).length;

  const pick = async () => {
    const path = await openFile({ multiple: false, filters: [{ name: "Text", extensions: ["txt", "csv", "list", "conf"] }] });
    if (typeof path !== "string") return;
    try {
      const body = await proxiesApi.readFile(path);
      // A WireGuard config is imported alone, named after its file.
      if (/^\s*\[interface\]\s*$/im.test(body)) {
        setName(path.split(/[\\/]/).pop()?.replace(/\.conf$/i, "") ?? "");
        setText(body);
        return;
      }
      setText((t0) => (t0.trim() ? `${t0.trimEnd()}\n${body}` : body));
    } catch (e) {
      toast("error", errorMessage(e));
    }
  };

  const run = async () => {
    setBusy(true);
    try {
      const before = new Set(useProxies.getState().list.map((p) => p.id));
      const r = await proxiesApi.import({ text, kind, group, rotateUrl, name });
      setBad(r.bad);
      toast("success", t("proxies.imported", { added: r.added, duplicates: r.duplicates, bad: r.bad.length }));
      if (checkAfter && r.added) {
        await useProxies.getState().refresh();
        const fresh = useProxies.getState().list.filter((p) => !before.has(p.id)).map((p) => p.id);
        void useProxies.getState().check(fresh);
      }
      if (!r.bad.length) onClose();
    } catch (e) {
      toast("error", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t("proxies.importTitle")}
      width="max-w-2xl"
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={busy || !lines} onClick={() => void run()}>
            {t("proxies.importN", { count: lines })}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-xs text-muted">{t("proxies.importHelp")}</p>
        <Textarea
          className="h-48 w-full font-mono text-xs"
          spellCheck={false}
          placeholder={"socks5://user:pass@1.2.3.4:1080\n1.2.3.4:8080:user:pass\nuser:pass@proxy.example:3128 # Shop A\nvless://…@server.example:443?…#Tokyo\nhysteria2://pass@server.example:443?sni=…#Seoul"}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => void pick()}>
            <Upload size={14} />
            {t("proxies.fromFile")}
          </Button>
          <div className="flex-1" />
          <span className="text-xs text-muted">{t("proxies.defaultKind")}</span>
          <Select
            value={kind}
            onChange={setKind}
            options={["http", "https", "socks4", "socks5"].map((k) => ({ value: k, label: k.toUpperCase() }))}
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-muted">
            {t("proxies.group")}
            <Input className="mt-1 w-full" list="proxy-groups" value={group} placeholder={t("proxies.groupPlaceholder")} onChange={(e) => setGroup(e.target.value)} />
            <datalist id="proxy-groups">
              {groups.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          </label>
          <label className="text-xs text-muted">
            {t("proxies.rotateUrl")}
            <Input className="mt-1 w-full" value={rotateUrl} placeholder="https://provider.example/change-ip?key=…" onChange={(e) => setRotateUrl(e.target.value)} />
          </label>
        </div>
        <Checkbox checked={checkAfter} onChange={setCheckAfter} label={t("proxies.checkAfter")} />
        {bad.length > 0 && (
          <div className="max-h-32 overflow-y-auto rounded-lg border border-danger/40 bg-danger/5 p-2 text-xs">
            <p className="mb-1 font-medium text-danger">{t("proxies.badLines", { count: bad.length })}</p>
            {bad.slice(0, 50).map((b) => (
              <div key={b.line} className="truncate font-mono" title={b.error}>
                {b.line}: {b.text}
                {b.error && <span className="ml-2 font-sans text-danger">{b.error}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}
