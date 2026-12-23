/**
 * New profiles from elsewhere (34): browser profiles on this machine with
 * their cookies, bookmarks and saved passwords, or a list another antidetect
 * tool exported.
 */
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { AlertTriangle, CheckCircle2, FileText, Globe, KeyRound, RefreshCw, Upload, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge, Button, Checkbox, Dialog, Segmented, Select, cx } from "@/components/ui";
import {
  errorText,
  type ImportBrowserResult,
  type ImportPreviewRow,
  type ImportSource,
  type LoginSkipReason,
  profilesApi,
  useProfiles,
} from "@/lib/profiles";
import { useApp } from "@/lib/store";

function close() {
  useProfiles.getState().openDialog(null);
}

function toast(kind: "success" | "error" | "info", m: string) {
  useApp.getState().toast(kind, m);
}

const BROWSER: Record<ImportSource["browser"], string> = {
  chrome: "Chrome",
  edge: "Edge",
  brave: "Brave",
  chromium: "Chromium",
  firefox: "Firefox",
};

type Tab = "browsers" | "file";

const REASONS: LoginSkipReason[] = ["v20", "keyring_locked", "keyring", "primary_password", "undecryptable", "unsupported"];

/** One new profile's outcome: what came across, and why some saved passwords did not. */
function ResultRow({ r }: { r: ImportBrowserResult }) {
  const { t } = useTranslation();
  const reasons = REASONS.filter((k) => (r.loginsReasons?.[k] ?? 0) > 0).map((k) => t(`profiles.importOther.reasons.${k}`, { count: r.loginsReasons?.[k] ?? 0 }));
  return (
    <li className="flex gap-2.5 border-b border-line px-3 py-2 text-sm last:border-0" data-testid="import-result">
      {r.id ? <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-success" /> : <XCircle size={15} className="mt-0.5 shrink-0 text-red-500" />}
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{r.name ?? r.key}</div>
        {r.error ? (
          <div className="text-xs text-red-500">{errorText(r.error)}</div>
        ) : (
          <>
            <div className="text-xs text-muted">{t("profiles.importOther.resultCounts", { cookies: r.cookies ?? 0, bookmarks: r.bookmarks ?? 0 })}</div>
            {r.loginsError ? (
              <div className="text-xs text-red-500" data-testid="import-result-logins">
                {t("profiles.importOther.loginsFailed", { error: errorText(r.loginsError) })}
              </div>
            ) : (
              r.logins !== undefined && (
                <div className="text-xs" data-testid="import-result-logins">
                  {t("profiles.importOther.loginsLine", { imported: r.logins, skipped: r.loginsSkipped ?? 0 })}
                  {reasons.length > 0 && <span className="text-amber-700 dark:text-amber-300">: {reasons.join("; ")}</span>}
                </div>
              )
            )}
          </>
        )}
      </div>
    </li>
  );
}

export function ImportOtherDialog() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>("browsers");
  const [busy, setBusy] = useState(false);
  const library = useProfiles((s) => s.library);
  const [engine, setEngine] = useState("auto");
  const [groupId, setGroupId] = useState("");

  // From browsers
  const [sources, setSources] = useState<ImportSource[] | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [cookies, setCookies] = useState(true);
  const [bookmarks, setBookmarks] = useState(true);
  // Off until asked for: the most sensitive thing a profile holds, and reading it may bring up the keyring's prompt.
  const [logins, setLogins] = useState(false);
  /** What a run with saved passwords brought across, shown before the dialog closes. */
  const [done, setDone] = useState<ImportBrowserResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // From a file
  const [path, setPath] = useState("");
  const [rows, setRows] = useState<ImportPreviewRow[] | null>(null);
  const [total, setTotal] = useState(0);

  const scan = async () => {
    setError(null);
    setSources(null);
    try {
      const list = await profilesApi.importSources();
      setSources(list);
      setPicked([]);
    } catch (e) {
      setError(errorText(e));
      setSources([]);
    }
  };

  useEffect(() => {
    void scan();
  }, []);

  const pickFile = async () => {
    const p = await openFile({
      multiple: false,
      filters: [{ name: t("profiles.importOther.fileKinds"), extensions: ["csv", "tsv", "txt", "json"] }],
    });
    if (typeof p !== "string") return;
    setPath(p);
    setRows(null);
    setError(null);
    setBusy(true);
    try {
      const r = await profilesApi.previewImportList(p);
      setRows(r.rows);
      setTotal(r.total);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const runBrowsers = async () => {
    setBusy(true);
    setError(null);
    try {
      const { results } = await profilesApi.importBrowsers({ keys: picked, engine, cookies, bookmarks, logins, groupId: groupId || null, tags: [] });
      const ok = results.filter((r) => r.id);
      const bad = results.filter((r) => r.error);
      if (ok.length) {
        toast(
          "success",
          t("profiles.importOther.doneBrowsers", {
            count: ok.length,
            cookies: ok.reduce((n, r) => n + (r.cookies ?? 0), 0),
            bookmarks: ok.reduce((n, r) => n + (r.bookmarks ?? 0), 0),
          }),
        );
      }
      const warned = new Set(ok.flatMap((r) => r.warnings ?? []));
      for (const w of warned) toast("info", t(`profiles.importOther.warnings.${w}`, { defaultValue: w }));
      if (bad.length) toast("error", t("profiles.importOther.failed", { count: bad.length, names: bad.map((r) => r.name ?? r.key).join(", ") }));
      // Saved passwords: each profile's line (imported, skipped and why) stays on screen.
      if (logins && results.length) setDone(results);
      else if (ok.length) close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const runFile = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await profilesApi.importList({ path, engine, groupId: groupId || null, tags: [] });
      if (r.ids.length) toast("success", t("profiles.import.done", { count: r.ids.length }));
      if (r.failed.length) {
        toast("error", t("profiles.importOther.failedRows", { count: r.failed.length, rows: r.failed.map((f) => f.row).join(", ") }));
      }
      if (r.ids.length) close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const groupOptions = [
    { value: "", label: tab === "file" ? t("profiles.importOther.groupFromFile") : t("profiles.scope.ungrouped") },
    ...library.groups.map((g) => ({ value: g.id, label: g.name })),
  ];
  const canRun = tab === "browsers" ? picked.length > 0 && (cookies || bookmarks || logins) : !!rows?.length;

  if (done) {
    return (
      <Dialog
        open
        onClose={close}
        title={t("profiles.importOther.title")}
        width="max-w-2xl"
        footer={
          <Button variant="primary" onClick={close}>
            {t("common.close")}
          </Button>
        }
      >
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium">{t("profiles.importOther.results")}</p>
          <ul className="max-h-80 overflow-y-auto rounded-lg border border-line">
            {done.map((r) => (
              <ResultRow key={r.key} r={r} />
            ))}
          </ul>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={close}
      dismissable={!busy}
      title={t("profiles.importOther.title")}
      width="max-w-2xl"
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" disabled={busy || !canRun} onClick={() => void (tab === "browsers" ? runBrowsers() : runFile())}>
            <Upload size={14} />
            {busy
              ? t("profiles.form.working")
              : t("profiles.import.run", { count: tab === "browsers" ? picked.length : (rows?.length ?? 0) })}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Segmented<Tab>
          value={tab}
          onChange={(v) => {
            setTab(v);
            setError(null);
          }}
          options={[
            { value: "browsers", label: <span className="inline-flex items-center gap-1.5"><Globe size={13} /> {t("profiles.importOther.fromBrowsers")}</span> },
            { value: "file", label: <span className="inline-flex items-center gap-1.5"><FileText size={13} /> {t("profiles.importOther.fromFile")}</span> },
          ]}
        />

        {tab === "browsers" ? (
          <>
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs text-muted">{t("profiles.importOther.browsersHint")}</p>
              <Button size="sm" className="shrink-0 whitespace-nowrap" onClick={() => void scan()} disabled={busy}>
                <RefreshCw size={12} /> {t("common.refresh")}
              </Button>
            </div>
            <div className="max-h-64 overflow-y-auto rounded-lg border border-line">
              {sources === null ? (
                <p className="p-3 text-sm text-muted">{t("profiles.importOther.scanning")}</p>
              ) : sources.length === 0 ? (
                <p className="p-3 text-sm text-muted">{t("profiles.importOther.noSources")}</p>
              ) : (
                sources.map((s) => (
                  <label
                    key={s.key}
                    className={cx("flex cursor-pointer items-center gap-3 border-b border-line px-3 py-2 last:border-0 hover:bg-panel-2", picked.includes(s.key) && "bg-accent/5")}
                  >
                    <Checkbox
                      checked={picked.includes(s.key)}
                      onChange={(v) => setPicked((cur) => (v ? [...cur, s.key] : cur.filter((k) => k !== s.key)))}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-sm">
                        <Badge>{BROWSER[s.browser]}</Badge>
                        <span className="truncate font-medium">{s.name}</span>
                      </div>
                      <div className="truncate text-xs text-muted" title={s.dir}>
                        {s.dir}
                        {s.profile ? ` · ${s.profile}` : ""}
                      </div>
                    </div>
                    <span className="shrink-0 text-xs text-muted">
                      {[s.cookies && t("profiles.importOther.hasCookies"), s.bookmarks && t("profiles.importOther.hasBookmarks"), s.logins && t("profiles.importOther.hasLogins")]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </label>
                ))
              )}
            </div>
            <div className="flex flex-wrap gap-4">
              <Checkbox checked={cookies} onChange={setCookies} label={t("profiles.importOther.takeCookies")} />
              <Checkbox checked={bookmarks} onChange={setBookmarks} label={t("profiles.importOther.takeBookmarks")} />
              <Checkbox checked={logins} onChange={setLogins} label={t("profiles.importOther.takeLogins")} />
            </div>
            {cookies && (
              <p className="flex gap-2 rounded-lg bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                {t("profiles.importOther.cookieWarning")}
              </p>
            )}
            {logins && (
              <p className="flex gap-2 rounded-lg bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                <KeyRound size={14} className="mt-0.5 shrink-0" />
                {t("profiles.importOther.loginsHint")}
              </p>
            )}
          </>
        ) : (
          <>
            <p className="text-xs text-muted">{t("profiles.importOther.fileHint")}</p>
            <div className="flex items-center gap-2">
              <Button onClick={() => void pickFile()} disabled={busy}>
                <FileText size={14} /> {t("profiles.import.browse")}
              </Button>
              <span className="min-w-0 flex-1 truncate text-xs text-muted" title={path}>
                {path}
              </span>
            </div>
            {rows && (
              <div className="max-h-64 overflow-auto rounded-lg border border-line">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-panel text-left text-muted">
                    <tr>
                      <th className="px-2 py-1.5">#</th>
                      <th className="px-2 py-1.5">{t("profiles.columns.name")}</th>
                      <th className="px-2 py-1.5">{t("profiles.columns.proxy")}</th>
                      <th className="px-2 py-1.5">Cookie</th>
                      <th className="px-2 py-1.5">{t("profiles.columns.group")}</th>
                      <th className="px-2 py-1.5">{t("profiles.columns.engine")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, 200).map((r) => (
                      <tr key={r.row} className="border-t border-line">
                        <td className="px-2 py-1 text-muted">{r.row}</td>
                        <td className="px-2 py-1">{r.name || <span className="text-muted">—</span>}</td>
                        <td className="px-2 py-1">
                          {r.problems.includes("proxy") ? (
                            <span className="text-red-500">{t("profiles.importOther.badProxy")}</span>
                          ) : (
                            r.proxy ?? <span className="text-muted">—</span>
                          )}
                        </td>
                        <td className="px-2 py-1">
                          {r.problems.includes("cookies") ? <span className="text-red-500">{t("profiles.importOther.badCookies")}</span> : r.cookies || "—"}
                        </td>
                        <td className="px-2 py-1">{r.group || "—"}</td>
                        <td className="px-2 py-1">{engine === "auto" ? (r.engine === "camoucat" ? "Cat" : "Wolf") : engine === "camoucat" ? "Cat" : "Wolf"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {total > rows.length && <p className="p-2 text-xs text-muted">{t("profiles.importOther.capped", { count: rows.length, total })}</p>}
              </div>
            )}
          </>
        )}

        <div className="grid grid-cols-2 gap-3">
          <Select
            label={t("profiles.form.engine")}
            value={engine}
            onChange={setEngine}
            options={[
              { value: "auto", label: tab === "browsers" ? t("profiles.importOther.engineAuto") : t("profiles.importOther.engineAutoUa") },
              { value: "camouwolf", label: "Camouwolf · Chromium" },
              { value: "camoucat", label: "Camoucat · Firefox" },
            ]}
          />
          <Select label={t("profiles.import.intoGroup")} value={groupId} onChange={setGroupId} options={groupOptions} />
        </div>
        {error && <p className="text-sm text-red-500">{error}</p>}
      </div>
    </Dialog>
  );
}
