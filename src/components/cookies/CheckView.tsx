/**
 * The cookie check over every profile (67): how many cookies each has, how
 * many expired or end soon, and which sites it is signed in to and until when.
 */
import { FolderDown, Play, Search } from "lucide-react";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { locale } from "@/lib/i18n";
import { Badge, Button, Checkbox, cx, Input, Select } from "@/components/ui";
import { cookiesApi, type CookieFormat, dateOf, relative, type Site, useCookieCheck } from "@/lib/cookies";
import { errorMessage } from "@/lib/ipc";
import { errorText } from "@/lib/profiles";
import { useApp } from "@/lib/store";
import { RunDot, useProfileList } from "./ProfilePickers";

export function CheckView({ onOpen }: { onOpen: (id: string) => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const profiles = useProfileList();
  const { rows, at, running } = useCookieCheck();
  const [sites, setSites] = useState<Site[]>([]);
  const [soonDays, setSoonDays] = useState("7");
  const [site, setSite] = useState("any");
  const [onlyOut, setOnlyOut] = useState(false);
  const [q, setQ] = useState("");
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  useEffect(() => {
    void cookiesApi.sites().then(setSites).catch(() => undefined);
  }, []);

  const run = async () => {
    const ids = profiles.map((p) => p.id);
    useCookieCheck.setState({ running: true });
    setProgress({ done: 0, total: ids.length });
    const next: typeof rows = {};
    // A few at a time: every closed profile's database is opened (and decrypted when it is).
    const queue = [...ids];
    const worker = async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        try {
          const [r] = await cookiesApi.check([id], Number(soonDays));
          if (r) next[id] = r;
        } catch (e) {
          next[id] = { id, error: errorMessage(e) };
        }
        setProgress((p) => (p ? { ...p, done: p.done + 1 } : p));
        useCookieCheck.setState({ rows: { ...useCookieCheck.getState().rows, [id]: next[id] } });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    useCookieCheck.setState({ rows: next, at: Date.now(), running: false });
    setProgress(null);
  };

  const shown = useMemo(() => {
    const f = q.trim().toLowerCase();
    return profiles.filter((p) => {
      if (f && !p.name.toLowerCase().includes(f)) return false;
      const r = rows[p.id];
      if (site !== "any") {
        // A site picked: those signed in to it, or (onlyOut) those that are not.
        const signed = r?.sites?.some((x) => x.id === site && x.state === "in") ?? false;
        if (onlyOut ? signed : !signed) return false;
      } else if (onlyOut && r?.sites?.some((x) => x.state === "in")) return false;
      return true;
    });
  }, [profiles, rows, q, site, onlyOut]);

  const exportMany = async (format: CookieFormat) => {
    const dir = await openFile({ directory: true, multiple: false });
    if (typeof dir !== "string") return;
    try {
      const r = await cookiesApi.exportMany([...selected], format, dir);
      toast(r.failed.length ? "error" : "success", t("cookies.check.exportedMany", { count: r.written.length, failed: r.failed.length }));
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const siteName = (id: string) => sites.find((s) => s.id === id)?.name ?? id;

  return (
    <div className="relative flex min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <Button size="sm" variant="primary" disabled={running || !profiles.length} onClick={() => void run()}>
          <Play size={14} />
          {running && progress ? t("cookies.check.running", progress) : t("cookies.check.run")}
        </Button>
        <span className="text-xs text-muted">{at ? t("cookies.check.at", { when: new Date(at).toLocaleTimeString(locale()) }) : t("cookies.check.hint")}</span>
        <span className="ml-auto" />
        <Select
          value={soonDays}
          onChange={setSoonDays}
          label={t("cookies.check.soon")}
          options={["3", "7", "14", "30"].map((d) => ({ value: d, label: t("cookies.check.soonDays", { count: Number(d) }) }))}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <div className="relative min-w-48 flex-1">
          <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
          <Input className="w-full pl-8" placeholder={t("cookies.searchProfiles")} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <Select
          value={site}
          onChange={setSite}
          label={t("cookies.check.site")}
          options={[{ value: "any", label: t("cookies.check.anySite") }, ...sites.map((s) => ({ value: s.id, label: s.name }))]}
        />
        <Checkbox checked={onlyOut} onChange={setOnlyOut} label={site === "any" ? t("cookies.check.onlyOutAny") : t("cookies.check.onlyOut")} />
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="mb-16 w-full text-sm">
          <thead className="sticky top-0 z-10 bg-panel text-left text-xs text-muted">
            <tr className="border-b border-line">
              <th className="w-9 px-3 py-2">
                <Checkbox
                  checked={shown.length > 0 && shown.every((p) => selected.has(p.id))}
                  indeterminate={selected.size > 0}
                  onChange={(v) => setSelected(v ? new Set(shown.map((p) => p.id)) : new Set())}
                />
              </th>
              <th className="px-2 py-2 font-medium">{t("cookies.check.profile")}</th>
              <th className="px-2 py-2 text-right font-medium">{t("cookies.check.cookies")}</th>
              <th className="px-2 py-2 text-right font-medium">{t("cookies.filters.expired")}</th>
              <th className="px-2 py-2 text-right font-medium">{t("cookies.filters.soon")}</th>
              <th className="px-2 py-2 font-medium">{t("cookies.check.signedIn")}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => {
              const r = rows[p.id];
              return (
                <tr key={p.id} className={cx("border-b border-line/60 hover:bg-panel-2/60", selected.has(p.id) && "bg-accent/5")}>
                  <td className="px-3 py-1.5">
                    <Checkbox
                      checked={selected.has(p.id)}
                      onChange={(v) =>
                        setSelected((s) => {
                          const n = new Set(s);
                          v ? n.add(p.id) : n.delete(p.id);
                          return n;
                        })
                      }
                    />
                  </td>
                  <td className="px-2 py-1.5">
                    <button type="button" className="inline-flex items-center gap-2 hover:underline" onClick={() => onOpen(p.id)}>
                      <RunDot p={p} />
                      {p.name}
                    </button>
                  </td>
                  {!r ? (
                    <td colSpan={4} className="px-2 py-1.5 text-xs text-muted">
                      —
                    </td>
                  ) : r.error ? (
                    <td colSpan={4} className="px-2 py-1.5 text-xs text-danger">
                      {r.error === "locked" ? t("cookies.check.locked") : r.error.replace(/^\[\w+\]\s*/, "")}
                    </td>
                  ) : (
                    <>
                      <td className="px-2 py-1.5 text-right tabular-nums">{r.total}</td>
                      <td className={cx("px-2 py-1.5 text-right tabular-nums", r.expired ? "text-danger" : "text-muted")}>{r.expired}</td>
                      <td className={cx("px-2 py-1.5 text-right tabular-nums", r.soon ? "text-warning" : "text-muted")}>{r.soon}</td>
                      <td className="px-2 py-1.5">
                        <div className="flex flex-wrap gap-1">
                          {r.sites?.map((s) => (
                            <Badge
                              key={s.id}
                              color={s.state === "in" ? "#10b981" : "#ef4444"}
                              title={s.expires > 0 ? `${dateOf(s.expires)} (${relative(s.expires)})` : t("cookies.status.sessionHint")}
                            >
                              {siteName(s.id)}
                              {s.state === "expired" ? ` · ${t("cookies.status.expired")}` : s.expires > 0 ? ` · ${relative(s.expires)}` : ""}
                            </Badge>
                          ))}
                          {!r.sites?.length && <span className="text-xs text-muted">{t("cookies.check.none")}</span>}
                        </div>
                      </td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {selected.size > 0 && (
        <div className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2 shadow-xl">
          <span className="px-1 text-sm">{t("cookies.check.selected", { count: selected.size })}</span>
          <Button size="sm" onClick={() => void exportMany("json")}>
            <FolderDown size={14} />
            {t("cookies.check.exportJson")}
          </Button>
          <Button size="sm" onClick={() => void exportMany("netscape")}>
            <FolderDown size={14} />
            {t("cookies.check.exportNetscape")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            {t("common.cancel")}
          </Button>
        </div>
      )}
    </div>
  );
}
