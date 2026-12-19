/**
 * The log of recipe runs: what each profile did, where it failed, the
 * pictures it took, and the runs going on now (which can be stopped).
 */
import { ChevronRight, Image, ListChecks, Square, Table2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm } from "@/components/Prompt";
import { Badge, Button, cx, EmptyState } from "@/components/ui";
import { api, on } from "@/lib/ipc";
import { errorText, formatDateTime } from "@/lib/profiles";
import { type ProfileRun, recipesApi, type Run } from "@/lib/recipes";
import { useApp } from "@/lib/store";

const STATE_COLOR: Record<string, string> = { waiting: "#64748b", opening: "#0ea5e9", running: "#6d5efc", closing: "#64748b", done: "#10b981" };

export function RunsView({ onOpenTable }: { onOpenTable: (name: string) => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRuns(await recipesApi.runs(200));
    } catch (e) {
      toast("error", errorText(e));
    }
  }, [toast]);

  useEffect(() => {
    void load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Many changes come at once while profiles run: one reload for a burst.
    const sub = on("runs://changed", () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, 400);
    });
    return () => {
      if (timer) clearTimeout(timer);
      void sub.then((f) => f());
    };
  }, [load]);

  useEffect(() => {
    if (runs && !open && runs[0]?.state === "running") setOpen(runs[0].id);
  }, [runs, open]);

  if (runs && !runs.length) return <EmptyState icon={<ListChecks size={26} />} title={t("automation.runs.emptyTitle")} body={t("automation.runs.emptyBody")} />;

  const resultOf = (p: ProfileRun) => {
    if (p.state !== "done") return <Badge color={STATE_COLOR[p.state]}>{t(`automation.runs.state.${p.state}`)}</Badge>;
    if (p.cancelled) return <span className="text-xs text-muted">{t("automation.runs.cancelled")}</span>;
    if (p.ok) return <span className="text-xs text-success">{p.stoppedAt !== null ? t("automation.runs.stoppedAt", { step: p.stoppedAt + 1 }) : t("automation.runs.ok")}</span>;
    return <span className="text-xs text-danger">{errorText(p.error ?? "")}</span>;
  };

  return (
    <div className="min-w-0 flex-1 overflow-y-auto">
      <div className="flex items-center gap-2 px-6 pt-4">
        <p className="mr-auto text-xs text-muted">{t("automation.runs.explain")}</p>
        {!!runs?.length && (
          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              if (await askConfirm(t("automation.runs.clearTitle"), t("automation.runs.clearBody"), { danger: true, confirmLabel: t("automation.runs.clear") }))
                await recipesApi.clearRuns().then(load, (e) => toast("error", errorText(e)));
            }}
          >
            {t("automation.runs.clear")}
          </Button>
        )}
      </div>
      <div className="space-y-2 p-6 pt-3">
        {runs?.map((r) => {
          const expanded = open === r.id;
          const done = r.profiles.filter((p) => p.state === "done").length;
          return (
            <div key={r.id} className="rounded-lg border border-line">
              <button type="button" className="flex w-full items-center gap-3 px-4 py-2.5 text-left" onClick={() => setOpen(expanded ? null : r.id)}>
                <ChevronRight size={14} className={cx("shrink-0 text-muted transition-transform", expanded && "rotate-90")} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium">{r.recipeName}</span>
                    {r.taskName && <span className="truncate text-xs text-muted">· {r.taskName}</span>}
                    <Badge color="#64748b">{t(`automation.runs.source.${r.source}`)}</Badge>
                  </div>
                  <div className="text-xs text-muted">
                    {formatDateTime(r.startedAt)}
                    {r.finishedAt && ` → ${formatDateTime(r.finishedAt)}`}
                  </div>
                </div>
                {r.state === "running" ? (
                  <Badge color="#6d5efc">{t("automation.runs.progress", { done, total: r.profiles.length })}</Badge>
                ) : (
                  <span className="text-xs whitespace-nowrap">
                    <span className="text-success">{t("automation.runs.okCount", { count: r.ok })}</span>
                    {r.failed > 0 && <span className="text-danger"> · {t("automation.runs.failedCount", { count: r.failed })}</span>}
                    {r.state === "cancelled" && <span className="text-muted"> · {t("automation.runs.cancelled")}</span>}
                  </span>
                )}
                {r.rows > 0 && <Badge color="#10b981">{t("automation.runs.rows", { count: r.rows })}</Badge>}
              </button>
              {expanded && (
                <div className="border-t border-line px-4 py-3">
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    {r.state === "running" && (
                      <Button size="sm" variant="danger" onClick={() => void recipesApi.cancelRun(r.id).catch((e) => toast("error", errorText(e)))}>
                        <Square size={12} />
                        {t("automation.runs.stop")}
                      </Button>
                    )}
                    {r.tables.map((name) => (
                      <Button key={name} size="sm" variant="ghost" onClick={() => onOpenTable(name)}>
                        <Table2 size={13} />
                        {name}
                      </Button>
                    ))}
                  </div>
                  <table className="w-full text-sm">
                    <thead className="text-left text-xs text-muted">
                      <tr>
                        <th className="py-1 pr-2 font-medium">{t("automation.runs.profile")}</th>
                        <th className="px-2 py-1 font-medium">{t("automation.runs.result")}</th>
                        <th className="px-2 py-1 text-right font-medium">{t("automation.runs.steps")}</th>
                        <th className="px-2 py-1 text-right font-medium">{t("automation.runs.rowsCol")}</th>
                        <th className="px-2 py-1 font-medium" />
                      </tr>
                    </thead>
                    <tbody>
                      {r.profiles.map((p) => {
                        const okSteps = p.steps.filter((s) => s.ok && !s.skipped).length;
                        return (
                          <tr key={p.profileId} className="border-t border-line/60 align-top">
                            <td className="py-1.5 pr-2">
                              {p.profileName}
                              {p.attempts > 1 && <span className="ml-1 text-xs text-muted">({t("automation.runs.attempts", { count: p.attempts })})</span>}
                              {p.passes > 1 && <span className="ml-1 text-xs text-muted">({t("automation.runs.passes", { count: p.passes })})</span>}
                            </td>
                            <td className="max-w-md px-2 py-1.5">{resultOf(p)}</td>
                            <td className="px-2 py-1.5 text-right text-xs text-muted tabular-nums">{p.steps.length ? `${okSteps}/${p.steps.length}` : "—"}</td>
                            <td className="px-2 py-1.5 text-right text-xs tabular-nums">{p.rows || "—"}</td>
                            <td className="px-2 py-1.5">
                              <div className="flex flex-wrap justify-end gap-1">
                                {p.screenshots.map((f) => (
                                  <Button key={f} size="sm" variant="ghost" title={f} onClick={() => void api.openAppFile(f).catch((e) => toast("error", errorText(e)))}>
                                    <Image size={12} />
                                    {f.split(/[\\/]/).pop()?.replace(/\.png$/, "")}
                                  </Button>
                                ))}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
