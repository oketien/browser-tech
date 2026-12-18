/**
 * The cookie robot (68): tasks that open profiles on a schedule and browse
 * sites in them like a person, so they look lived in; with a log of runs.
 */
import { Bot, Pencil, Play, Plus, Square, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm } from "@/components/Prompt";
import { Badge, Button, Card, Checkbox, cx, Dialog, EmptyState, IconButton, Input, Segmented, Switch, Textarea } from "@/components/ui";
import { NEW_TASK, type RobotEntry, robotApi, type RobotTask, type Schedule, SITE_PRESETS } from "@/lib/cookies";
import { on } from "@/lib/ipc";
import { errorText, formatDateTime, useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";
import { ProfileMultiPicker } from "./ProfilePickers";

interface Progress {
  id: string;
  done: number;
  total: number;
  url: string;
}

export function RobotView() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [tasks, setTasks] = useState<RobotTask[] | null>(null);
  const [log, setLog] = useState<RobotEntry[]>([]);
  const [editing, setEditing] = useState<RobotTask | null>(null);
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const profiles = useProfiles((s) => s.profiles);

  const load = useCallback(async () => {
    try {
      const [r, l] = await Promise.all([robotApi.list(), robotApi.log(200)]);
      setTasks(r.tasks);
      setLog(l);
    } catch (e) {
      toast("error", errorText(e));
    }
  }, [toast]);

  useEffect(() => {
    void load();
    const subs = [
      on("robot://changed", () => void load()),
      on<{ type?: string } & Partial<Progress>>("engine://event", (e) => {
        if (e.type === "robot-progress" && e.id) setProgress((p) => ({ ...p, [e.id as string]: e as Progress }));
      }),
    ];
    return () => subs.forEach((s) => void s.then((f) => f()));
  }, [load]);

  const act = async (run: () => Promise<unknown>) => {
    try {
      await run();
      await load();
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const schedText = (s: Schedule) => {
    if (s.kind === "interval")
      return s.everyMinutes % 60 === 0 ? t("cookies.robot.everyHours", { count: s.everyMinutes / 60 }) : t("cookies.robot.everyMinutes", { count: s.everyMinutes });
    if (s.kind === "daily") {
      const days = s.days.length && s.days.length < 7 ? s.days.map((d) => t(`cookies.robot.day${d}`)).join(", ") : t("cookies.robot.everyDay");
      return t("cookies.robot.dailyAt", { at: s.at, days });
    }
    return t("cookies.robot.manual");
  };

  if (tasks && !tasks.length) {
    return (
      <div className="flex min-w-0 flex-1 flex-col">
        <EmptyState
          icon={<Bot size={26} />}
          title={t("cookies.robot.emptyTitle")}
          body={t("cookies.robot.emptyBody")}
          action={
            <Button variant="primary" onClick={() => setEditing({ ...NEW_TASK, name: t("cookies.robot.defaultName") })}>
              <Plus size={14} />
              {t("cookies.robot.new")}
            </Button>
          }
        />
        {editing && <TaskDialog task={editing} onClose={() => setEditing(null)} onSaved={() => void load()} />}
      </div>
    );
  }

  return (
    <div className="min-w-0 flex-1 overflow-y-auto">
      <div className="flex items-center gap-2 px-6 pt-4">
        <p className="mr-auto max-w-2xl text-xs text-muted">{t("cookies.robot.explain")}</p>
        <Button size="sm" variant="primary" onClick={() => setEditing({ ...NEW_TASK, name: t("cookies.robot.defaultName") })}>
          <Plus size={14} />
          {t("cookies.robot.new")}
        </Button>
      </div>
      <div className="grid gap-3 p-6 pt-3 xl:grid-cols-2">
        {tasks?.map((task) => {
          const running = task.running;
          const states = running ? Object.entries(running) : [];
          const done = states.filter(([, s]) => s === "done").length;
          const targetCount = new Set([...task.profileIds, ...Object.values(profiles).filter((p) => p.groupId && task.groupIds.includes(p.groupId)).map((p) => p.id)]).size;
          return (
            <Card key={task.id} className="p-4">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-semibold">{task.name}</span>
                    {running && <Badge color="#6d5efc">{t("cookies.robot.runningCount", { done, total: states.length })}</Badge>}
                  </div>
                  <div className="mt-0.5 text-xs text-muted">
                    {schedText(task.schedule)} · {t("cookies.robot.targets", { count: targetCount })} · {t("cookies.robot.sites", { count: task.urls.length })} ·{" "}
                    {t("cookies.robot.perRun", { count: task.pages })}
                  </div>
                </div>
                <Switch checked={task.enabled} label={t("cookies.robot.enabled")} onChange={(v) => void act(() => robotApi.setEnabled(task.id, v))} />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                <div>
                  <div className="text-muted">{t("cookies.robot.next")}</div>
                  <div>{task.enabled && task.nextRunAt ? formatDateTime(task.nextRunAt) : "—"}</div>
                </div>
                <div>
                  <div className="text-muted">{t("cookies.robot.last")}</div>
                  <div>
                    {task.last?.finishedAt
                      ? `${formatDateTime(task.last.finishedAt)} · ${t("cookies.robot.lastResult", { ok: task.last.ok, profiles: task.last.profiles, visited: task.last.visited })}`
                      : "—"}
                  </div>
                </div>
              </div>
              {running && (
                <div className="mt-3 space-y-1">
                  {states.map(([pid, st]) => {
                    const pr = progress[pid];
                    return (
                      <div key={pid} className="flex items-center gap-2 text-xs">
                        <span className="w-40 truncate">{profiles[pid]?.name ?? pid}</span>
                        <Badge color={st === "done" ? "#10b981" : st === "browsing" ? "#6d5efc" : "#64748b"}>{t(`cookies.robot.state.${st}`)}</Badge>
                        {st === "browsing" && pr && (
                          <span className="min-w-0 flex-1 truncate text-muted">
                            {pr.done + 1}/{pr.total} · {pr.url}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="mt-3 flex gap-2">
                {running ? (
                  <Button size="sm" variant="danger" onClick={() => void act(() => robotApi.stop(task.id))}>
                    <Square size={13} />
                    {t("cookies.robot.stop")}
                  </Button>
                ) : (
                  <Button size="sm" variant="primary" disabled={!targetCount} onClick={() => void act(() => robotApi.start(task.id))}>
                    <Play size={13} />
                    {t("cookies.robot.runNow")}
                  </Button>
                )}
                <Button size="sm" onClick={() => setEditing(task)}>
                  <Pencil size={13} />
                  {t("common.edit")}
                </Button>
                <IconButton
                  label={t("common.delete")}
                  className="ml-auto"
                  onClick={async () => {
                    if (await askConfirm(t("cookies.robot.deleteTitle", { name: task.name }), undefined, { danger: true, confirmLabel: t("common.delete") }))
                      await act(() => robotApi.remove(task.id));
                  }}
                >
                  <Trash2 size={15} />
                </IconButton>
              </div>
            </Card>
          );
        })}
      </div>
      <div className="px-6 pb-8">
        <div className="mb-2 flex items-center">
          <h2 className="mr-auto text-sm font-semibold">{t("cookies.robot.log")}</h2>
          {log.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => void act(() => robotApi.clearLog())}>
              {t("cookies.robot.clearLog")}
            </Button>
          )}
        </div>
        {log.length ? (
          <table className="w-full rounded-lg border border-line text-sm">
            <thead className="text-left text-xs text-muted">
              <tr className="border-b border-line">
                <th className="px-3 py-2 font-medium">{t("cookies.robot.when")}</th>
                <th className="px-2 py-2 font-medium">{t("cookies.robot.task")}</th>
                <th className="px-2 py-2 font-medium">{t("cookies.check.profile")}</th>
                <th className="px-2 py-2 text-right font-medium">{t("cookies.robot.visited")}</th>
                <th className="px-2 py-2 font-medium">{t("cookies.robot.result")}</th>
              </tr>
            </thead>
            <tbody>
              {log.map((e, i) => (
                <tr key={i} className="border-b border-line/60 last:border-b-0">
                  <td className="px-3 py-1.5 text-xs whitespace-nowrap text-muted">{formatDateTime(e.startedAt)}</td>
                  <td className="px-2 py-1.5">{e.taskName}</td>
                  <td className="px-2 py-1.5">{e.profileName}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{e.visited}</td>
                  <td className={cx("px-2 py-1.5 text-xs", e.error ? "text-danger" : "text-muted")}>
                    {e.error
                      ? errorText(e.error)
                      : e.cancelled
                        ? t("cookies.robot.cancelled")
                        : e.failed.length
                          ? t("cookies.robot.someFailed", { count: e.failed.length })
                          : t("cookies.robot.ok")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="text-xs text-muted">{t("cookies.robot.noLog")}</div>
        )}
      </div>
      {editing && <TaskDialog task={editing} onClose={() => setEditing(null)} onSaved={() => void load()} />}
    </div>
  );
}

function TaskDialog({ task, onClose, onSaved }: { task: RobotTask; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [d, setD] = useState<RobotTask>(task);
  const [urls, setUrls] = useState(task.urls.join("\n"));
  const [saving, setSaving] = useState(false);
  const patch = (p: Partial<RobotTask>) => setD((x) => ({ ...x, ...p }));
  const sched = (p: Partial<Schedule>) => setD((x) => ({ ...x, schedule: { ...x.schedule, ...p } }));
  const lines = useMemo(() => urls.split(/\r?\n/).map((u) => u.trim()).filter((u) => u && !u.startsWith("#")), [urls]);
  const hours = d.schedule.everyMinutes % 60 === 0;

  const save = async (runNow: boolean) => {
    setSaving(true);
    try {
      const saved = await robotApi.save({ ...d, urls: lines });
      if (runNow) await robotApi.start(saved.id);
      onSaved();
      onClose();
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const ready = d.name.trim() && lines.length && (d.profileIds.length || d.groupIds.length);
  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-3xl"
      title={task.id ? t("cookies.robot.editTitle") : t("cookies.robot.new")}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button disabled={!ready || saving} onClick={() => void save(false)}>
            {t("common.save")}
          </Button>
          <Button variant="primary" disabled={!ready || saving} onClick={() => void save(true)}>
            <Play size={13} />
            {t("cookies.robot.saveRun")}
          </Button>
        </>
      }
    >
      <div className="grid gap-5 md:grid-cols-2">
        <div className="space-y-3">
          <label className="block space-y-1">
            <span className="text-xs text-muted">{t("cookies.robot.name")}</span>
            <Input className="w-full" value={d.name} onChange={(e) => patch({ name: e.target.value })} />
          </label>
          <div className="space-y-1">
            <span className="text-xs text-muted">{t("cookies.robot.profiles")}</span>
            <ProfileMultiPicker value={d.profileIds} onChange={(ids) => patch({ profileIds: ids })} groupIds={d.groupIds} onGroups={(ids) => patch({ groupIds: ids })} />
          </div>
          <div className="space-y-1.5">
            <span className="block text-xs text-muted">{t("cookies.robot.schedule")}</span>
            <Segmented<Schedule["kind"]>
              value={d.schedule.kind}
              onChange={(kind) => sched({ kind })}
              options={[
                { value: "manual", label: t("cookies.robot.manual") },
                { value: "interval", label: t("cookies.robot.interval") },
                { value: "daily", label: t("cookies.robot.daily") },
              ]}
            />
            {d.schedule.kind === "interval" && (
              <div className="flex items-center gap-2 text-sm">
                {t("cookies.robot.every")}
                <Input
                  type="number"
                  min={hours ? 1 : 5}
                  className="w-20"
                  value={hours ? d.schedule.everyMinutes / 60 : d.schedule.everyMinutes}
                  onChange={(e) => sched({ everyMinutes: Math.max(1, Number(e.target.value) || 1) * (hours ? 60 : 1) })}
                />
                <Segmented<"h" | "m">
                  value={hours ? "h" : "m"}
                  onChange={(u) => sched({ everyMinutes: u === "h" ? Math.max(1, Math.round(d.schedule.everyMinutes / 60)) * 60 : Math.max(5, d.schedule.everyMinutes - 1) })}
                  options={[
                    { value: "h", label: t("cookies.robot.hoursUnit") },
                    { value: "m", label: t("cookies.robot.minutesUnit") },
                  ]}
                />
              </div>
            )}
            {d.schedule.kind === "daily" && (
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-sm">
                  {t("cookies.robot.at")}
                  <Input type="time" className="w-28" value={d.schedule.at} onChange={(e) => sched({ at: e.target.value || "09:00" })} />
                </div>
                <div className="flex flex-wrap gap-1">
                  {[1, 2, 3, 4, 5, 6, 0].map((day) => {
                    const on = d.schedule.days.includes(day);
                    return (
                      <button
                        key={day}
                        type="button"
                        onClick={() => sched({ days: on ? d.schedule.days.filter((x) => x !== day) : [...d.schedule.days, day] })}
                        className={cx("h-7 rounded-md border px-2 text-xs", on ? "border-accent bg-accent/10" : "border-line text-muted")}
                      >
                        {t(`cookies.robot.day${day}`)}
                      </button>
                    );
                  })}
                </div>
                <div className="text-xs text-muted">{t("cookies.robot.daysHint")}</div>
              </div>
            )}
            <div className="text-xs text-muted">{t("cookies.robot.scheduleHint")}</div>
          </div>
        </div>
        <div className="space-y-3">
          <div className="space-y-1">
            <div className="flex items-center">
              <span className="mr-auto text-xs text-muted">{t("cookies.robot.urls", { count: lines.length })}</span>
            </div>
            <Textarea className="h-40 w-full font-mono text-xs" placeholder={"vnexpress.net\nhttps://en.wikipedia.org/wiki/Special:Random"} value={urls} onChange={(e) => setUrls(e.target.value)} />
            <div className="flex flex-wrap gap-1">
              {SITE_PRESETS.map((p) => (
                <Button
                  key={p.id}
                  size="sm"
                  variant="ghost"
                  onClick={() => setUrls((u) => [...new Set([...u.split(/\r?\n/).map((x) => x.trim()).filter(Boolean), ...p.urls])].join("\n"))}
                >
                  <Plus size={12} />
                  {t(`cookies.robot.preset.${p.id}`)}
                </Button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-xs text-muted">{t("cookies.robot.pages")}</span>
              <Input type="number" min={1} max={100} className="w-full" value={d.pages} onChange={(e) => patch({ pages: Number(e.target.value) || 1 })} />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-muted">{t("cookies.robot.concurrency")}</span>
              <Input type="number" min={1} max={20} className="w-full" value={d.concurrency} onChange={(e) => patch({ concurrency: Number(e.target.value) || 1 })} />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-muted">{t("cookies.robot.dwellMin")}</span>
              <Input type="number" min={3} className="w-full" value={d.dwellMin} onChange={(e) => patch({ dwellMin: Number(e.target.value) || 3 })} />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-muted">{t("cookies.robot.dwellMax")}</span>
              <Input type="number" min={3} className="w-full" value={d.dwellMax} onChange={(e) => patch({ dwellMax: Number(e.target.value) || 3 })} />
            </label>
          </div>
          <div className="space-y-2">
            <Checkbox checked={d.scroll} onChange={(v) => patch({ scroll: v })} label={t("cookies.robot.scroll")} />
            <Checkbox checked={d.clickLinks} onChange={(v) => patch({ clickLinks: v })} label={t("cookies.robot.clickLinks")} />
            <Checkbox checked={d.headless} onChange={(v) => patch({ headless: v })} label={t("cookies.robot.headless")} />
            <div className="text-xs text-muted">{t("cookies.robot.headlessHint")}</div>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
